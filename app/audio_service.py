"""AudioService — single source of truth for playback state.

Owns two MpvProcess instances for crossfade-capable playback, runs an event-drain
timer on the Qt main thread that translates mpv JSON events into Qt signals. Handles:
  * load / play / pause / stop / seek
  * volume / speed
  * repeat modes (off / line / word / song) with server-side re-seek
  * song-end detection + repeat resolution
  * audiobook-mode position restore (per-folder)
  * dual-instance track preloading for gapless transitions

Emits these Qt signals (the WebBridge turns them into JS events):
  * position_changed(int)       — milliseconds (only while playing)
  * state_changed(str)          — "loading" | "playing" | "paused" | "stopped" | "ended"
  * track_loaded(dict)          — {path, title, duration_ms, resume_ms}
  * error_occurred(str)
  * repeat_mode_changed(str)    — "off" | "line" | "word" | "song"
  * repeat_target_changed(int | None)
"""

import json
import datetime
import logging
import math
import os
import threading
import time
import tempfile
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from PyQt6.QtCore import QObject, QTimer, pyqtSignal

from app.mpv_process import MpvProcess
from app import playback_positions
from app import ram_prefetch

logger = logging.getLogger(__name__)

from app.paths import CONFIG_FILE as _CONFIG_FILE

# mpv property observation IDs (arbitrary stable integers)
_OBS_TIME_POS = 1001
_OBS_DURATION = 1002
_OBS_PAUSE = 1003

# How often we tick (ms) — drives position_changed emit rate while playing
_TICK_MS = 50

# Autosave current position to SQLite at most this often (seconds)
_AUTOSAVE_INTERVAL_S = 5.0

# Repeat rewind margin (ms) — how early before target end to re-seek
_REPEAT_MARGIN_MS = 15


class AudioService(QObject):
    """Single source of truth for audio playback."""

    position_changed = pyqtSignal(int)
    state_changed = pyqtSignal(str)
    track_loaded = pyqtSignal(dict)
    error_occurred = pyqtSignal(str)
    repeat_mode_changed = pyqtSignal(str)
    repeat_target_changed = pyqtSignal("QVariant")  # int line id, word id, or None
    volume_changed = pyqtSignal(float)  # 0.0-1.0
    seeked = pyqtSignal(int)  # position_ms after a user/programmatic seek
    rate_changed = pyqtSignal(float)  # playback rate (0.1-4.0)
    sleep_triggered = pyqtSignal(float)  # fade_seconds - emitted when a sleep fade begins
    alarms_changed = pyqtSignal()        # sleep/wake entries changed - persist + refresh UI

    def __init__(self, parent: Optional[QObject] = None):
        super().__init__(parent)
        socket_dir = tempfile.gettempdir()
        self._mpv_a = MpvProcess(socket_path=os.path.join(socket_dir, "aria-mpv-a"))
        self._mpv_b = MpvProcess(socket_path=os.path.join(socket_dir, "aria-mpv-b"))
        self._active: MpvProcess = self._mpv_a
        self._standby: MpvProcess = self._mpv_b
        self._standby_path: Optional[str] = None
        self._standby_path_pending: Optional[str] = None
        self._standby_path_queued: Optional[str] = None  # deferred preload until crossfade ends
        self._started = False

        # State
        self._state = "stopped"           # loading | playing | paused | stopped | ended
        self._track_ended = False
        self._track_path: Optional[str] = None
        self._track_title: str = ""
        self._track_duration_ms: int = 0
        self._position_ms: int = 0
        self._editor_track = False
        self._editor_path: Optional[str] = None
        self._volume: float = 0.5         # 0.0–1.0
        self._speed: float = 1.0

        # Repeat
        self._repeat_mode: str = "off"    # off | line | word | song
        self._repeat_target_id: Optional[int] = None  # line id (for line/word) or None
        self._repeat_window_ms: Optional[Tuple[int, int]] = None  # (startMs, endMs) for line/word loop

        # Crossfade
        self._crossfade_seconds: float = 0.0    # -3.0 to +3.0
        self._crossfade_state: str = "idle"     # idle | fading_out | crossfading | fading_in
        self._crossfade_elapsed: float = 0.0
        self._crossfade_duration: float = 0.0

        # Sleep alarms (list-based; wake alarms live in WakeService)
        self._sleep_entries: list[dict] = []   # [{id, kind, target/remaining, fade_ms, days, armed, next_fire}]
        self._sleep_fade_state: str = "idle"   # idle | fading
        self._sleep_fade_elapsed: float = 0.0
        self._sleep_fade_duration: float = 0.0

        # Wake fade-in for "resume queue" alarms - always starts at 0 volume
        self._wake_fade_active: bool = False
        self._wake_fade_elapsed: float = 0.0
        self._wake_fade_duration: float = 0.0
        self._wake_fade_target: float = 0.5

        # Audiobook mode
        self._audiobook_folders: list[str] = []

        # Position autosave
        self._last_autosave: float = 0.0

        # QTimer for event drain
        self._timer = QTimer(self)
        self._timer.setInterval(_TICK_MS)
        self._timer.timeout.connect(self._on_tick)
        self._timer.start()

        # Load audiobook_root from config.json (best-effort, swallow errors)
        self._load_audiobook_root()

    # ── Lifecycle ────────────────────────────────────────────────────

    def start(self) -> bool:
        if self._started:
            return True
        ok_a = self._mpv_a.start()
        ok_b = self._mpv_b.start()
        if not ok_a or not ok_b:
            self._emit_error("mpv failed to start — is it installed and on PATH?")
            return False
        # Observe properties on both instances
        for mpv in (self._mpv_a, self._mpv_b):
            mpv.observe_property("time-pos", _OBS_TIME_POS)
            mpv.observe_property("duration", _OBS_DURATION)
            mpv.observe_property("pause", _OBS_PAUSE)
        self._started = True
        # Apply last-known volume/speed to both
        for mpv in (self._mpv_a, self._mpv_b):
            mpv.set_property("volume", self._volume * 100)
            mpv.set_property("speed", self._speed)
        logger.info("[AudioService] started (dual mpv)")
        return True

    def shutdown(self) -> None:
        if self._timer:
            self._timer.stop()
        # Save current position before quitting
        self._maybe_autosave(force=True)
        self._mpv_a.shutdown()
        self._mpv_b.shutdown()
        logger.info("[AudioService] shut down")

    # ── Public commands (called by WebBridge) ────────────────────────
    def load_track(self, file_path: str, auto_play: bool = True,
                   editor_mode: bool = False, chapter_start_ms: int = -1) -> None:
        """Load a track. Resumes from saved position if audiobook-mode applies.
        When auto_play is False, loads silently without playing any audio.
        When editor_mode is True, the track loops on end (editor behavior).
        chapter_start_ms: for M4B files with chapters, seek to this offset."""
        if not self._started and not self.start():
            return
        if not file_path:
            self._emit_error("load_track: empty path")
            return

        # Cancel any active crossfade
        if self._crossfade_state != "idle":
            self._crossfade_state = "idle"
            self._standby.set_property("pause", True)
            self._standby.set_property("volume", 0)

        # Stale-file check
        if not Path(file_path).is_file():
            try:
                from app.library import delete_song_by_path, get_song_by_path
                row = get_song_by_path(file_path)
                if row:
                    delete_song_by_path(file_path)
                    logger.info("[AudioService] file gone, removed stale row: %s",
                                file_path)
            except Exception as e:
                logger.debug("[AudioService] stale-file cleanup failed: %s", e)
            self._emit_error(f"File not found: {file_path}")
            self._set_state("stopped")
            return

        path = str(Path(file_path).resolve()) if file_path else file_path
        # Warm the page cache so mpv and the visualizer both read from RAM.
        # Music only: audiobook files can be very large.
        if not self._is_audiobook_path(path):
            ram_prefetch.prefetch(path)
        self._track_path = path
        self._track_title = Path(path).name
        self._track_ended = False
        self._position_ms = 0
        self._track_duration_ms = 0
        self._set_state("loading")
        if editor_mode:
            self._editor_track = True
            self._editor_path = path
        self._emit_track_loaded(path, self._track_title, 0, resume_ms=0)

        # Determine seek position: chapter_start_ms >= 0 means explicitly set
        # (even 0 = start at beginning). -1 means not set, check audiobook resume.
        seek_ms = 0
        if chapter_start_ms >= 0:
            seek_ms = chapter_start_ms
            logger.info("[AudioService] chapter seek: %s @ %dms", path, seek_ms)
        elif self._is_audiobook_path(path):
            saved = playback_positions.get(path)
            if saved and saved > 0:
                seek_ms = saved
                logger.info(
                    "[AudioService] audiobook resume: %s @ %dms", path, seek_ms
                )

        if not auto_play:
            self._active.set_property("pause", True)

        self._active.command("loadfile", path, "replace")

        # Clear standby — a new explicit load invalidates any preloaded track
        self._standby_path = None
        self._standby_path_pending = None
        self._standby_path_queued = None

        # Re-apply volume/speed (mpv resets to 100 on new file).
        self._active.set_property("volume", self._volume * 100)
        self._active.set_property("speed", self._speed)

        # Re-apply EQ on active (mpv resets audio filters on new file)
        self._apply_eq_to(self._active)

        # If loading silently (auto_play=False), set state explicitly.
        if not auto_play:
            self._set_state("paused")

        # If we have a seek position, seek after mpv has loaded the file.
        if seek_ms > 0:
            self._pending_seek_ms = seek_ms
            self._pending_seek_at = time.time()
        else:
            self._pending_seek_ms = None

        # Auto-play unless explicitly suppressed
        if auto_play:
            self.play()

    def set_editor_mode(self, enabled: bool, file_path: str = "") -> None:
        """Set/clear the editor mode flag. Called by JS via WebBridge.

        ``file_path`` registers which track the lyrics editor has open, so
        end-of-track can tell the edited song apart from other queue items.
        """
        self._editor_track = bool(enabled)
        if enabled:
            if file_path:
                self._editor_path = str(Path(file_path).resolve())
        else:
            self._editor_path = None

    def preload_standby(self, file_path: str) -> None:
        """Pre-load a track into the standby instance asynchronously.
        All commands are fire-and-forget so the main thread never blocks.
        _standby_path is confirmed when file-loaded event arrives.
        If a crossfade is in progress, the load is queued — the standby
        instance is still playing and must not be overwritten."""
        if not file_path or not Path(file_path).is_file():
            return
        # While crossfading, the standby instance is still playing the
        # previous track (fading out). Don't overwrite it — queue instead.
        if self._crossfade_state != "idle":
            self._standby_path_queued = str(Path(file_path).resolve())
            return
        path = str(Path(file_path).resolve())
        # Warm the next track into RAM while the current one plays, so a
        # backup-induced disk stall can't hurt the transition or the visualizer.
        if not self._is_audiobook_path(path):
            ram_prefetch.prefetch(path)
        self._standby_path_pending = path
        # Pause BEFORE loading: a very short file can otherwise reach EOF
        # before the trailing pause command is processed, leaving a dead
        # standby that later swaps in silently.
        self._standby.set_property("pause", True, wait=False)
        self._standby.command("loadfile", path, "replace", wait=False)
        self._standby.set_property("pause", True, wait=False)
        self._standby.command("set_property", "volume", self._volume * 100, wait=False)
        self._standby.command("set_property", "speed", self._speed, wait=False)
        self._standby.set_property("pause", True, wait=False)

    def _reload_track_for_replay(self, auto_play: bool) -> None:
        """Reload an ended/EOF track from the beginning.

        mpv has no playable file left after end-file, so setting pause=false
        alone does nothing. Re-issue loadfile and reapply the per-file state.
        """
        if not self._track_path:
            return
        self._track_ended = False
        self._pending_seek_ms = None
        self._position_ms = 0
        self.position_changed.emit(0)
        self._set_state("loading")
        self._active.command("loadfile", self._track_path, "replace", wait=False)
        self._active.set_property("volume", self._volume * 100, wait=False)
        self._active.set_property("speed", self._speed, wait=False)
        self._apply_eq_to(self._active)
        self._active.set_property("pause", not auto_play, wait=False)
        self._set_state("playing" if auto_play else "paused")

    def play(self) -> None:
        if not self._started and not self.start():
            return
        if not self._track_path:
            return
        if self._track_ended:
            self._reload_track_for_replay(True)
            return
        self._active.set_property("pause", False)
        # Synchronous state emission so MPRIS clients see the change immediately
        # without waiting for the mpv observer loop. _set_state dedups.
        self._set_state("playing")

    def pause(self) -> None:
        if not self._started and not self.start():
            return
        self._active.set_property("pause", True)
        # Synchronous state emission so MPRIS clients see the change immediately
        # without waiting for the mpv observer loop. _set_state dedups.
        self._set_state("paused")

    def stop(self) -> None:
        """Pause playback and return to the beginning of the track. Does NOT unload."""
        if not self._started and not self.start():
            return
        if not self._track_path:
            return
        if self._track_ended:
            self._reload_track_for_replay(False)
            self._set_state("stopped")
            return
        self._active.set_property("pause", True)
        self.seek(0)
        # Synchronous state emission so MPRIS clients see the change immediately.
        self._set_state("stopped")

    def seek(self, position_ms: int) -> None:
        if not self._started and not self.start():
            return
        if position_ms is None:
            return
        position_ms = max(0, int(position_ms))
        self._active.command("seek", position_ms / 1000.0, "absolute")
        # Optimistic position update — observer will confirm
        self._position_ms = position_ms
        self.position_changed.emit(self._position_ms)
        # Emit Seeked signal so MPRIS clients (and any other observer) are
        # notified of the position change per the MPRIS spec. Deduplication
        # of identical positions is the consumer's responsibility.
        self.seeked.emit(self._position_ms)
        self._maybe_autosave(force=True)

    def set_volume(self, volume: float) -> None:
        v = max(0.0, min(1.0, float(volume)))
        self._volume = v
        if self._started:
            # Fire-and-forget (wait=False) like EQ: volume changes don't need a
            # synchronous response, and skipping the blocking reply poll keeps
            # rapid slider/wheel changes off the main thread's event loop.
            for mpv in (self._mpv_a, self._mpv_b):
                mpv.set_property("volume", v * 100, wait=False)
        self.volume_changed.emit(v)

    @property
    def volume(self) -> float:
        return self._volume

    @property
    def state(self) -> str:
        """Current playback state: loading|playing|paused|stopped|ended."""
        return self._state

    def set_speed(self, speed: float) -> None:
        s = max(0.1, min(4.0, float(speed)))
        self._speed = s
        if self._started:
            for mpv in (self._mpv_a, self._mpv_b):
                mpv.set_property("speed", s)
        self.rate_changed.emit(s)

    def set_eq_gains(self, gains: list[float]) -> None:
        """Store EQ gains and, only if EQ is enabled, apply them to mpv.

        Storing gains must NOT enable the EQ: opening the EQ panel loads the
        saved gains, and force-enabling here would switch the EQ on just by
        looking at it. The EQ stays off until the user enables it.
        """
        self._eq_gains = gains
        if not getattr(self, '_eq_enabled', False):
            return
        if self._mpv_a:
            self._mpv_a.reapply_eq(gains)
            self._mpv_b.reapply_eq(gains)

    def set_eq_enabled(self, enabled: bool) -> None:
        """Enable or disable EQ. When disabling, removes all filters."""
        self._eq_enabled = enabled
        if self._mpv_a:
            if enabled:
                gains = getattr(self, '_eq_gains', [0.0] * 10)
                self._mpv_a.reapply_eq(gains)
                self._mpv_b.reapply_eq(gains)
            else:
                self._mpv_a.disable_eq()
                self._mpv_b.disable_eq()

    def clear_eq(self) -> None:
        """Clear EQ gains and remove filters from mpv."""
        self._eq_gains = [0.0] * 10
        self._eq_enabled = False
        if self._mpv_a:
            self._mpv_a.disable_eq()
            self._mpv_b.disable_eq()

    def _apply_eq_to(self, mpv) -> None:
        """Apply saved EQ gains to a specific mpv instance. Always synchronous —
        ensures the filter chain is fully ready before standby is considered preloaded
        or before active starts playback."""
        if not mpv:
            return
        if not getattr(self, '_eq_enabled', False):
            return
        gains = getattr(self, '_eq_gains', None)
        if gains:
            mpv.disable_eq_sync()
            mpv.apply_eq_chain_sync(gains)

    def set_crossfade_seconds(self, seconds: float) -> None:
        """Set crossfade duration. Positive = overlap, negative = gap/silence."""
        self._crossfade_seconds = max(-3.0, min(3.0, float(seconds)))

    # ── Repeat ───────────────────────────────────────────────────────

    def set_repeat(self, mode: str, target_id: Optional[int] = None,
                   start_ms: Optional[int] = None, end_ms: Optional[int] = None) -> None:
        """Set repeat mode. mode: off | line | word | song."""
        mode = (mode or "off").lower()
        if mode not in ("off", "line", "word", "song", "playlist"):
            mode = "off"
        if self._repeat_mode != mode:
            self._repeat_mode = mode
            self.repeat_mode_changed.emit(mode)
        new_target = int(target_id) if (target_id is not None and mode != "song") else None
        if self._repeat_target_id != new_target:
            self._repeat_target_id = new_target
            self.repeat_target_changed.emit(new_target)
        if start_ms is not None and end_ms is not None and end_ms > start_ms:
            self._repeat_window_ms = (int(start_ms), int(end_ms))
        else:
            self._repeat_window_ms = None

    # ── Audiobook root configuration ─────────────────────────────────

    def set_audiobook_root(self, path: str) -> None:
        """Legacy single-folder setter. Adds to list if not already present."""
        path = (path or "").strip()
        if path and path not in self._audiobook_folders:
            self._audiobook_folders.append(path)
        logger.info("[AudioService] audiobook_folders: %r", self._audiobook_folders)

    def set_audiobook_folders(self, folders: list[str]) -> None:
        """Set the full list of audiobook folders."""
        self._audiobook_folders = [f for f in folders if f and f.strip()]
        logger.info("[AudioService] audiobook_folders set to: %r", self._audiobook_folders)

    def get_audiobook_folders(self) -> list[str]:
        return list(self._audiobook_folders)

    def get_audiobook_root(self) -> str:
        """Legacy getter — returns first folder or empty string."""
        return self._audiobook_folders[0] if self._audiobook_folders else ""

    def _is_audiobook_path(self, file_path: str) -> bool:
        if not self._audiobook_folders:
            return False
        try:
            target = Path(file_path).expanduser().resolve()
            for folder in self._audiobook_folders:
                if not folder:
                    continue
                root = Path(folder).expanduser().resolve()
                if target.is_relative_to(root):
                    return True
        except (ValueError, OSError):
            pass
        return False

    def _load_audiobook_root(self) -> None:
        try:
            if _CONFIG_FILE.exists():
                data = json.loads(_CONFIG_FILE.read_text(encoding="utf-8"))
                # Support both legacy single path and new multi-folder array
                folders = data.get("audiobook_folders", [])
                if not folders:
                    single = data.get("audiobook_root", "")
                    if single:
                        folders = [single]
                self._audiobook_folders = folders
        except Exception as e:
            logger.warning("[AudioService] could not read config.json: %s", e)

    def _save_audiobook_root(self) -> None:
        pass  # persisted via WebBridge._config_cache + debounced atomic write

    # ── Event drain (Qt main thread) ─────────────────────────────────

    _pending_seek_ms: Optional[int] = None
    _pending_seek_at: float = 0.0

    def _on_tick(self) -> None:
        # Crossfade detection — must run BEFORE event drain so we start
        # the overlap before end-file arrives and triggers a swap.
        self._handle_crossfade()

        # Drain active events — drive state
        for ev in self._active.drain_events():
            self._handle_event(ev)

        # Drain standby events — watch for file-loaded to confirm preload
        for ev in self._standby.drain_events():
            if ev.get("event") == "file-loaded" and self._standby_path_pending:
                self._standby_path = self._standby_path_pending
                self._standby_path_pending = None
                self._apply_eq_to(self._standby)

        # Apply any pending post-load seek (for audiobook resume)
        if self._pending_seek_ms is not None and self._track_duration_ms > 0:
            self._active.command(
                "seek", self._pending_seek_ms / 1000.0, "absolute"
            )
            self._position_ms = self._pending_seek_ms
            self._pending_seek_ms = None
            self.position_changed.emit(self._position_ms)
        elif (
            self._pending_seek_ms is not None
            and time.time() - self._pending_seek_at > 3.0
        ):
            # Give up after 3s — duration never arrived
            logger.warning("[AudioService] pending seek timed out")
            self._pending_seek_ms = None

        # Repeat re-seek logic
        self._handle_repeat()

        # Sleep timer / alarm / wake
        self._handle_sleep_timers()

        # Autosave position
        self._maybe_autosave()

    def _handle_event(self, ev: Dict[str, Any]) -> None:
        name = ev.get("event")
        if name == "file-loaded":
            self._sync_state_from_mpv()
        elif name == "tracks-changed":
            pass
        elif name == "pause":
            paused = ev.get("reason") is not None or bool(ev.get("flags", 0) & 1)
            # mpv emits "pause" with no data — check property instead
        elif name == "unpause":
            pass
        elif name == "end-file":
            reason = ev.get("reason", "eof")
            if reason == "eof":
                self._handle_end_of_track()
            elif reason == "error":
                self._emit_error(f"mpv end-file error: {ev.get('error')}")
                self._set_state("stopped")
        elif name == "property-change":
            self._handle_property_change(ev)
        elif name == "log-message":
            pass
        # Other events ignored

    def _sync_state_from_mpv(self) -> None:
        """Read mpv's actual pause property and reconcile our state.

        Called after file-loaded because we may have set pause=False BEFORE
        mpv finished loading, in which case the property-change event was
        swallowed (no change to report). Querying forces the real state.
        """
        if not self._track_path:
            return
        paused = self._active.get_property("pause")
        if paused is None:
            return
        new_state = "paused" if paused else "playing"
        self._set_state(new_state)

    def _handle_property_change(self, ev: Dict[str, Any]) -> None:
        name = ev.get("name")
        data = ev.get("data")
        if name == "time-pos" and data is not None:
            ms = int(data * 1000)
            if ms != self._position_ms:
                self._position_ms = ms
                self.position_changed.emit(ms)
        elif name == "duration" and data is not None:
            dur = int(data * 1000)
            if dur != self._track_duration_ms:
                self._track_duration_ms = dur
                # Re-emit track_loaded with duration filled in
                if self._track_path:
                    self._emit_track_loaded(
                        self._track_path,
                        self._track_title,
                        dur,
                        resume_ms=0,  # already played or about to
                    )
        elif name == "pause":
            new_state = "paused" if data else "playing"
            if self._track_path is None:
                new_state = "stopped"
            elif self._state == "loading":
                # If we just finished loading and pause=False, transition to playing
                if not data:
                    new_state = "playing"
            self._set_state(new_state)

    def _handle_repeat(self) -> None:
        """If repeat mode is line/word and we're at/past the window end, re-seek to start."""
        if self._repeat_mode not in ("line", "word"):
            return
        if self._repeat_window_ms is None:
            return
        if self._state != "playing":
            return
        start_ms, end_ms = self._repeat_window_ms
        if self._position_ms < end_ms - 50:
            return
        self.seek(start_ms)

    # ── Sleep alarms (list-based) ─────────────────────────────────────

    def load_sleep_entries(self, entries: list) -> None:
        """Load persisted sleep entries and re-arm them."""
        self._sleep_entries = []
        for e in (entries or []):
            d = dict(e)
            if d.get("armed"):
                self._compute_next_fire(d)
            else:
                d["next_fire"] = None
            self._sleep_entries.append(d)

    def upsert_sleep_entry(self, entry: dict) -> None:
        """Create or update a sleep entry. Entry carries `armed`."""
        eid = entry.get("id")
        for i, e in enumerate(self._sleep_entries):
            if e.get("id") == eid:
                self._sleep_entries[i] = dict(entry)
                self._sleep_entries[i]["armed"] = bool(entry.get("armed"))
                if self._sleep_entries[i]["armed"]:
                    self._compute_next_fire(self._sleep_entries[i])
                else:
                    self._sleep_entries[i]["next_fire"] = None
                self.alarms_changed.emit()
                return
        new = dict(entry)
        new["armed"] = bool(entry.get("armed"))
        if new["armed"]:
            self._compute_next_fire(new)
        else:
            new["next_fire"] = None
        self._sleep_entries.append(new)
        self.alarms_changed.emit()

    def set_sleep_armed(self, eid: str, armed: bool) -> None:
        for e in self._sleep_entries:
            if e.get("id") == eid:
                e["armed"] = bool(armed)
                if e["armed"]:
                    # A re-armed "in" timer starts its full duration from now;
                    # a stale armed_at would fire instantly.
                    if e.get("kind") == "in":
                        e["armed_at"] = time.time()
                    self._compute_next_fire(e)
                else:
                    e["next_fire"] = None
                self.alarms_changed.emit()
                return

    def delete_sleep_entry(self, eid: str) -> None:
        self._sleep_entries = [e for e in self._sleep_entries if e.get("id") != eid]
        self.alarms_changed.emit()

    def get_sleep_entries(self) -> list:
        out = []
        for e in self._sleep_entries:
            d = dict(e)
            d.pop("next_fire", None)
            out.append(d)
        return out

    def _compute_next_fire(self, entry: dict) -> None:
        """Compute the next fire epoch for a sleep entry (runtime field)."""
        entry["next_fire"] = None
        try:
            now = datetime.datetime.now()
            if entry.get("kind") == "in":
                armed_at = entry.get("armed_at") or time.time()
                remaining = entry.get("remaining_ms", 0)
                entry["next_fire"] = float(armed_at) + float(remaining) / 1000.0
                return
            target = entry.get("target", "")
            h, m = map(int, target.split(":"))
            base = now.replace(hour=h, minute=m, second=0, microsecond=0)
            days = entry.get("days") or []
            if days:
                iso = set(int(d) for d in days)
                for offset in range(0, 8):
                    day = base + datetime.timedelta(days=offset)
                    if day.isoweekday() in iso and day > now:
                        entry["next_fire"] = day.timestamp()
                        return
            else:
                if base > now:
                    entry["next_fire"] = base.timestamp()
                else:
                    entry["next_fire"] = (base + datetime.timedelta(days=1)).timestamp()
        except Exception:
            entry["next_fire"] = None

    def _fire_sleep_entry(self, entry: dict) -> None:
        """A sleep entry reached its time - fade out and stop. Weekly entries
        re-arm for the next matching day; one-shot entries deactivate."""
        if entry.get("days"):
            entry["armed"] = True
            self._compute_next_fire(entry)
        else:
            entry["armed"] = False
            entry["next_fire"] = None
        if self._sleep_fade_state == "idle":
            self._start_sleep_fade(entry.get("fade_ms", 5000))

    def _handle_sleep_timers(self) -> None:
        """Per-tick sleep alarm checks + fade ramp."""
        fired = False
        for entry in self._sleep_entries:
            if not entry.get("armed"):
                continue
            nf = entry.get("next_fire")
            if nf is None:
                self._compute_next_fire(entry)
                nf = entry.get("next_fire")
            if nf is not None and time.time() >= nf:
                self._fire_sleep_entry(entry)
                fired = True
        if fired:
            self.alarms_changed.emit()

        # Fade-out ramp
        if self._sleep_fade_state == "fading":
            self._sleep_fade_elapsed += _TICK_MS / 1000.0
            if self._sleep_fade_duration > 0:
                progress = min(1.0, self._sleep_fade_elapsed / self._sleep_fade_duration)
                vol = self._volume * math.sqrt(1.0 - progress)
                self._active.set_property("volume", max(0, int(vol * 100)))
            if self._sleep_fade_elapsed >= self._sleep_fade_duration:
                self._active.set_property("volume", 0)
                self._sleep_fade_state = "idle"
                self.stop()

        # Wake fade-in ramp (0 -> target) for resume-queue alarms
        if self._wake_fade_active:
            self._wake_fade_elapsed += _TICK_MS / 1000.0
            progress = min(1.0, self._wake_fade_elapsed / max(0.05, self._wake_fade_duration))
            vol = self._wake_fade_target * math.sqrt(progress)
            self._active.set_property("volume", max(0, int(vol * 100)))
            if progress >= 1.0:
                self._active.set_property("volume", int(self._wake_fade_target * 100))
                self._wake_fade_active = False

    def wake_fade_in(self, target_volume: float, fade_ms: int) -> None:
        """Fade the music player volume from 0 up to target over fade_ms.
        Always starts at 0 so the alarm is unmistakable. fade_ms <= 0 sets
        the target volume immediately. The target becomes the new master
        volume (it persists after the alarm is dismissed)."""
        self._volume = max(0.0, min(1.0, float(target_volume)))
        self.volume_changed.emit(self._volume)
        if fade_ms <= 0:
            self._active.set_property("volume", int(self._volume * 100))
            self._wake_fade_active = False
            return
        self._active.set_property("volume", 0)
        self._wake_fade_target = self._volume
        self._wake_fade_elapsed = 0.0
        self._wake_fade_duration = fade_ms / 1000.0
        self._wake_fade_active = True

    def _start_sleep_fade(self, fade_ms: int) -> None:
        """Begin a sleep fade-out. If fade_ms is 0, stop immediately."""
        self.sleep_triggered.emit(fade_ms / 1000.0)
        if fade_ms <= 0:
            self._active.set_property("volume", 0)
            self._sleep_fade_state = "idle"
            self.stop()
            return
        self._sleep_fade_state = "fading"
        self._sleep_fade_elapsed = 0.0
        self._sleep_fade_duration = fade_ms / 1000.0

    def _handle_crossfade(self) -> None:
        """Per-tick crossfade volume ramping."""
        if self._crossfade_state == "idle":
            if self._state == "playing" and self._standby_path and self._track_duration_ms > 0:
                remaining = self._track_duration_ms - self._position_ms
                # Positive crossfade: start overlap crossfade_seconds before end
                if self._crossfade_seconds > 0 and remaining <= self._crossfade_seconds * 1000:
                    if self._standby_is_dead():
                        logger.warning("[AudioService] standby EOF before crossfade; dropping preload")
                        self._clear_standby()
                        return
                    self._begin_crossfade()
                # Negative crossfade: fade out last abs(crossfade) ms
                elif self._crossfade_seconds < 0 and self._standby_path:
                    fade_out_ms = abs(self._crossfade_seconds) * 1000
                    if remaining <= fade_out_ms:
                        if self._standby_is_dead():
                            logger.warning("[AudioService] standby EOF before fade-out; dropping preload")
                            self._clear_standby()
                            return
                        self._crossfade_state = "fading_out"
                        self._crossfade_elapsed = 0.0
                        self._crossfade_duration = fade_out_ms / 1000.0
            return

        self._crossfade_elapsed += _TICK_MS / 1000.0

        if self._crossfade_state == "crossfading":
            # Positive crossfade: ramp new active up, old standby down
            if self._crossfade_elapsed >= self._crossfade_seconds:
                self._crossfade_state = "idle"
                self._active.set_property("volume", int(self._volume * 100))
                self._standby.set_property("volume", 0)
                self._standby.set_property("pause", True)
                # Drain any queued preload that was deferred during crossfade
                self._flush_queued_preload()
            else:
                progress = self._crossfade_elapsed / self._crossfade_seconds
                new_vol = int(self._volume * math.sqrt(progress) * 100)
                old_vol = int(self._volume * math.sqrt(1.0 - progress) * 100)
                self._active.set_property("volume", new_vol)
                self._standby.set_property("volume", old_vol)

        elif self._crossfade_state == "fading_out":
            # Negative crossfade: fade out old track before end
            if self._crossfade_elapsed >= self._crossfade_duration:
                self._active.set_property("volume", 0)
            else:
                progress = self._crossfade_elapsed / self._crossfade_duration
                vol = self._volume * math.sqrt(1.0 - progress)
                self._active.set_property("volume", max(0, int(vol * 100)))

        elif self._crossfade_state == "fading_in":
            # Negative crossfade: fade in new track after old ended
            if self._crossfade_elapsed >= self._crossfade_duration:
                self._crossfade_state = "idle"
                self._active.set_property("volume", int(self._volume * 100))
                self._flush_queued_preload()
            else:
                progress = self._crossfade_elapsed / self._crossfade_duration
                self._active.set_property("volume", int(self._volume * math.sqrt(progress) * 100))

    def _handle_end_of_track(self) -> None:
        # On the lyrics editor page, the song being edited must stop at the
        # end and rewind to 0 instead of advancing the queue. Only apply this
        # to the editor's own track: a different queue song may still finish
        # normally while the editor page is open.
        if (self._editor_track and self._editor_path
                and self._track_path == self._editor_path):
            # Reload paused at the start and re-apply volume/speed/EQ (mpv
            # resets those per file). Leaves the editor track ready to replay
            # without touching the queue.
            self._reload_track_for_replay(False)
            return
        if self._repeat_mode == "song":
            self._active.command("loadfile", self._track_path, "replace", wait=False)
            return

        # If crossfading or fading_in, don't interrupt — crossfade handles it
        if self._crossfade_state in ("crossfading", "fading_in"):
            return

        # fading_out: old track at volume 0, end-file arrived — swap and fade-in
        if self._crossfade_state == "fading_out" and self._standby_path:
            if self._swap_instances():
                self._crossfade_state = "fading_in"
                self._crossfade_elapsed = 0.0
                self._crossfade_duration = abs(self._crossfade_seconds)
                return

        if self._standby_path:
            # No crossfade: instant swap (current behavior)
            if self._swap_instances():
                return

        self._maybe_autosave(force=True)
        self._track_ended = True
        self._position_ms = 0
        self.position_changed.emit(0)
        self._set_state("ended")

    def _begin_crossfade(self) -> None:
        """Start positive crossfade: both tracks play simultaneously."""
        old_active = self._active
        self._active, self._standby = self._standby, old_active
        swap_path = self._standby_path
        self._standby_path = None
        self._standby_path_pending = None
        self._standby_path_queued = None

        self._track_path = swap_path
        self._track_title = Path(swap_path).name
        self._position_ms = 0

        # Read actual duration from preloaded standby so the seek bar works
        dur_sec = self._active.get_property("duration", 0) or 0
        self._track_duration_ms = int(dur_sec * 1000)

        self._active.command("seek", 0, "absolute")
        self._active.set_property("volume", 0)
        self._active.command("set_property", "pause", False, wait=False)
        self._emit_track_loaded(swap_path, self._track_title, self._track_duration_ms, resume_ms=0)

        self._crossfade_state = "crossfading"
        self._crossfade_elapsed = 0.0

    def _standby_is_dead(self) -> bool:
        """True when a preloaded standby has already reached EOF."""
        if not self._standby_path:
            return False
        try:
            if self._standby.get_property("eof-reached") is True:
                return True
            loaded_path = self._standby.get_property("path")
            return not loaded_path or str(loaded_path) != self._standby_path
        except Exception:
            return False

    def _clear_standby(self) -> None:
        self._standby_path = None
        self._standby_path_pending = None
        self._standby_path_queued = None

    def _swap_instances(self) -> bool:
        """Instant swap: standby → active with no crossfade."""
        if not self._standby_path:
            return False
        if self._standby_is_dead():
            logger.warning("[AudioService] standby reached EOF before swap; falling back")
            self._clear_standby()
            return False
        old_active = self._active
        self._active, self._standby = self._standby, old_active
        swap_path = self._standby_path
        self._standby_path = None
        self._standby_path_pending = None
        self._standby_path_queued = None

        self._track_path = swap_path
        self._track_title = Path(swap_path).name
        self._position_ms = 0

        # Read actual duration from preloaded standby so the seek bar works
        dur_sec = self._active.get_property("duration", 0) or 0
        self._track_duration_ms = int(dur_sec * 1000)

        self._active.command("seek", 0, "absolute")
        self._active.command("set_property", "pause", False, wait=False)
        self._emit_track_loaded(swap_path, self._track_title, self._track_duration_ms, resume_ms=0)
        return True

    def _flush_queued_preload(self) -> None:
        """Execute any preload that was deferred during a crossfade."""
        if self._standby_path_queued:
            queued = self._standby_path_queued
            self._standby_path_queued = None
            self.preload_standby(queued)

    # ── Position autosave ────────────────────────────────────────────

    def _maybe_autosave(self, force: bool = False) -> None:
        if not self._track_path or not self._is_audiobook_path(self._track_path):
            return
        now = time.time()
        if not force and (now - self._last_autosave) < _AUTOSAVE_INTERVAL_S:
            return
        self._last_autosave = now
        try:
            playback_positions.set(self._track_path, self._position_ms)
        except Exception as e:
            logger.warning("[AudioService] autosave failed: %s", e)

    # ── State helpers ────────────────────────────────────────────────

    def _set_state(self, new_state: str) -> None:
        if new_state != self._state:
            self._state = new_state
            self.state_changed.emit(new_state)

    def _emit_error(self, msg: str) -> None:
        logger.error("[AudioService] %s", msg)
        self.error_occurred.emit(msg)

    def _emit_track_loaded(
        self, path: str, title: str, duration_ms: int, resume_ms: int
    ) -> None:
        payload = {
            "path": path,
            "title": title,
            "duration_ms": int(duration_ms),
            "resume_ms": int(resume_ms),
        }
        self.track_loaded.emit(payload)
