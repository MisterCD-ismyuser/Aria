"""Audiobook Audio Service — single mpv instance for audiobook playback.

Created on-demand when an audiobook starts playing, destroyed when
the user plays music from the library. Completely separate from
AudioService (which handles music playback).
"""

import json
import logging
import os
import tempfile
import time
from pathlib import Path
from typing import Optional
from urllib.parse import quote

from PyQt6.QtCore import QObject, pyqtSignal, QTimer
from app.mpv_process import MpvProcess

logger = logging.getLogger(__name__)


class AudiobookAudioService(QObject):
    """Single mpv instance for audiobook playback. Created on demand."""

    position_changed = pyqtSignal(int)
    state_changed = pyqtSignal(str)
    track_loaded = pyqtSignal(dict)
    error_occurred = pyqtSignal(str)
    seeked = pyqtSignal(int)  # position_ms after a seek (for MPRIS Seeked signal)
    volume_changed = pyqtSignal(float)  # 0.0-1.0
    rate_changed = pyqtSignal(float)  # playback speed

    def _mpv_volume(self) -> float:
        return max(0.0, min(1.0, self._volume)) ** 0.5

    def __init__(self, parent=None):
        super().__init__(parent)
        self._mpv: Optional[MpvProcess] = None
        self._active = False
        self._state = "stopped"
        self._track_path: Optional[str] = None
        self._track_title: str = ""
        self._track_duration_ms: int = 0
        self._position_ms: int = 0
        self._volume: float = 0.5
        self._speed: float = 1.0
        self._pending_seek_ms: Optional[int] = None
        self._pending_seek_at: float = 0.0
        self._last_autosave: float = 0.0

        # Event drain timer
        self._tick_timer = QTimer(self)
        self._tick_timer.setInterval(50)
        self._tick_timer.timeout.connect(self._on_tick)

    @property
    def is_active(self) -> bool:
        return self._active

    # ── Lifecycle ─────────────────────────────────────────────────────

    def start(self):
        """Create the mpv subprocess on demand."""
        if self._mpv and self._mpv._process and self._mpv._process.poll() is None:
            self._active = True
            return

        socket_dir = tempfile.mkdtemp(prefix="aria-book-")
        socket_path = os.path.join(socket_dir, "aria-mpv-book")
        self._mpv = MpvProcess(socket_path=socket_path)
        if self._mpv.start():
            self._active = True
            # Set initial volume and speed
            self._mpv.set_property("volume", int(round(self._mpv_volume() * 100)))
            self._mpv.set_property("speed", self._speed)
            # Observe properties
            self._mpv.observe_property("time-pos")
            self._mpv.observe_property("duration")
            self._mpv.observe_property("pause")
            # Start event drain
            self._tick_timer.start()
            logger.info("[AudiobookAudioService] Started mpv instance")
        else:
            logger.error("[AudiobookAudioService] Failed to start mpv")
            self._mpv = None

    def stop(self):
        """Save position, pause, and destroy the mpv subprocess."""
        # Save position before destroying
        if self._track_path and self._position_ms > 0:
            from app import playback_positions
            playback_positions.set(self._track_path, self._position_ms)
            logger.info("[AudiobookAudioService] Saved position on stop: %s @ %dms", self._track_path, self._position_ms)
        if self._mpv and self._active:
            try:
                self._mpv.set_property("pause", True)
            except Exception:
                pass
        self._tick_timer.stop()
        if self._mpv:
            try:
                self._mpv.shutdown()
            except Exception:
                pass
            self._mpv = None
        self._active = False
        self._set_state("stopped")
        self._track_path = None
        self._track_title = ""
        self._track_duration_ms = 0
        self._position_ms = 0
        self._pending_seek_ms = None
        logger.info("[AudiobookAudioService] Stopped mpv instance")

    # ── Playback Control ──────────────────────────────────────────────

    def load(self, file_path: str, start_ms: int = 0):
        """Load a file and optionally seek to a position."""
        if not self._active or not self._mpv:
            return

        path = str(Path(file_path).resolve())
        self._track_path = path
        self._track_title = Path(path).name
        self._position_ms = 0
        self._track_duration_ms = 0
        self._set_state("loading")
        self._emit_track_loaded(path, self._track_title, 0)

        file_url = "file://" + quote(path, safe='/')
        self._mpv.command("loadfile", file_url, "replace", wait=False)

        # Apply volume and speed
        self._mpv.set_property("volume", int(round(self._mpv_volume() * 100)))
        self._mpv.set_property("speed", self._speed)

        # Seek to position after load
        if start_ms > 0:
            self._pending_seek_ms = start_ms
            self._pending_seek_at = time.time()

    def play(self):
        """Resume playback."""
        if not self._active or not self._mpv:
            return
        self._mpv.set_property("pause", False)
        # _set_state dedups, so it's safe to call even if mpv also confirms.
        self._set_state("playing")

    def pause(self):
        """Pause playback and save position."""
        if not self._active or not self._mpv:
            return
        self._mpv.set_property("pause", True)
        self._set_state("paused")
        # Save position on pause
        if self._track_path and self._position_ms > 0:
            from app import playback_positions
            playback_positions.set(self._track_path, self._position_ms)
            logger.info("[AudiobookAudioService] Saved position on pause: %s @ %dms", self._track_path, self._position_ms)

    def seek(self, position_ms: int):
        """Seek to a position in milliseconds."""
        if not self._active or not self._mpv:
            return
        position_ms = max(0, int(position_ms))
        self._mpv.command("seek", position_ms / 1000.0, "absolute")
        self._position_ms = position_ms
        self.position_changed.emit(self._position_ms)
        # Emit Seeked so MPRIS clients are notified per the spec.
        self.seeked.emit(self._position_ms)

    def set_volume(self, volume: float):
        """Set volume (0.0 to 1.0)."""
        self._volume = max(0.0, min(1.0, volume))
        if self._mpv:
            self._mpv.set_property("volume", int(round(self._mpv_volume() * 100)))
        self.volume_changed.emit(self._volume)

    def get_volume(self) -> float:
        """Return the current volume (0.0 to 1.0)."""
        return self._volume

    def set_speed(self, speed: float):
        """Set playback speed."""
        self._speed = speed
        if self._active and self._mpv:
            self._mpv.set_property("speed", self._speed)
        self.rate_changed.emit(self._speed)

    def get_position(self) -> int:
        return self._position_ms

    def get_duration(self) -> int:
        return self._track_duration_ms

    # ── Event Handling ────────────────────────────────────────────────

    def _on_tick(self):
        """Drain mpv events and update state."""
        if not self._active or not self._mpv:
            return

        for ev in self._mpv.drain_events():
            self._handle_event(ev)

        # Apply pending seek
        if self._pending_seek_ms is not None and self._track_duration_ms > 0:
            if time.time() - self._pending_seek_at > 0.5:
                self._mpv.command("seek", self._pending_seek_ms / 1000.0, "absolute")
                self._position_ms = self._pending_seek_ms
                self.position_changed.emit(self._position_ms)
                self.seeked.emit(self._position_ms)
                self._pending_seek_ms = None

        # Autosave position every 5 seconds
        if (self._state == "playing" and self._track_path
                and time.time() - self._last_autosave > 5):
            from app import playback_positions
            playback_positions.set(self._track_path, self._position_ms)
            self._last_autosave = time.time()

    def _handle_event(self, ev: dict):
        """Handle a single mpv event."""
        event = ev.get("event")

        if event == "end-file":
            reason = ev.get("reason", "unknown")
            if reason == "eof":
                self._set_state("ended")
            elif reason == "error":
                logger.error("[AudiobookAudioService] playback error: %s", ev.get("file", ""))
                self._set_state("stopped")
            elif reason == "stop":
                pass
            return

        if event == "property-change":
            name = ev.get("name")
            data = ev.get("data")
            if name == "time-pos" and data is not None:
                # Ignore stale positions while a chapter seek is pending — mpv
                # keeps reporting the previous playback position until the seek
                # to the chapter start has been applied.
                if self._pending_seek_ms is not None:
                    return
                ms = int(float(data) * 1000)
                if ms != self._position_ms:
                    self._position_ms = ms
                    self.position_changed.emit(self._position_ms)
            elif name == "duration" and data is not None:
                dur = int(float(data) * 1000)
                if dur != self._track_duration_ms:
                    self._track_duration_ms = dur
                    if self._track_path:
                        self._emit_track_loaded(
                            self._track_path, self._track_title, self._track_duration_ms
                        )
            elif name == "pause":
                if data is True:
                    self._set_state("paused")
                elif data is False and self._state == "paused":
                    self._set_state("playing")

        elif event == "file-loaded":
            pass

    # ── Helpers ───────────────────────────────────────────────────────

    def _set_state(self, state: str):
        if self._state != state:
            self._state = state
            self.state_changed.emit(state)

    def _emit_track_loaded(self, path: str, title: str, duration_ms: int):
        self.track_loaded.emit({
            "path": path,
            "title": title,
            "duration_ms": duration_ms,
            "resume_ms": 0,
        })
