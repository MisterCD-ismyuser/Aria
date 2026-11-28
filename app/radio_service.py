"""Radio Service — single mpv instance for internet radio playback.

Created on-demand when a station starts playing, destroyed when the user
stops radio or plays music/audiobooks. Completely separate from AudioService
and AudiobookAudioService.
"""

import json
import logging
import os
import re
import tempfile
import time
from typing import Optional

from PyQt6.QtCore import QObject, pyqtSignal, QTimer
from app.mpv_process import MpvProcess

logger = logging.getLogger(__name__)


class RadioService(QObject):
    """Single mpv instance for internet radio streaming."""

    metadata_changed = pyqtSignal(dict)
    state_changed = pyqtSignal(str)
    position_changed = pyqtSignal(int, int)  # (position_ms, behind_ms)
    seeked = pyqtSignal(int)  # position_ms after a seek (radio seeks are no-ops)

    _EVENT_PROPERTY_ID = 9001
    _OBS_TIME_POS = 9002

    def __init__(self, parent=None):
        super().__init__(parent)
        self._mpv: Optional[MpvProcess] = None
        self._active = False
        self._station_name = ""
        self._station_url = ""
        self._current_song = ""
        self._current_artist = ""
        self._bitrate = 0
        self._stream_title = ""

        self._position_ms = 0
        self._behind_ms = 0
        self._cache_duration_ms = 0
        self._play_start_time = 0.0
        self._has_initial_position = False
        self._cover_url = ""

        self._tick_timer = QTimer(self)
        self._tick_timer.setInterval(2000)
        self._tick_timer.timeout.connect(self._poll_metadata)

        self._event_timer = QTimer(self)
        self._event_timer.setInterval(150)
        self._event_timer.timeout.connect(self._on_tick)

        self._cache_timer = QTimer(self)
        self._cache_timer.setInterval(2000)
        self._cache_timer.timeout.connect(self._poll_cache_state)

    def play(self, url: str, station_name: str, volume: float = 1.0) -> bool:
        self.stop(emit_state=False)
        self._station_url = url
        self._station_name = station_name
        self._current_song = ""
        self._current_artist = ""
        self._position_ms = 0
        self._behind_ms = 0
        self._cache_duration_ms = 0
        self._play_start_time = 0.0
        self._has_initial_position = False

        socket_path = os.path.join(tempfile.gettempdir(), "aria-radio-mpv")
        self._mpv = MpvProcess(socket_path=socket_path)
        if not self._mpv.start():
            logger.error("[Radio] Failed to start mpv")
            self._mpv = None
            self.state_changed.emit("stopped")
            return False

        self._mpv.command("set_property", "volume", int(volume * 100))
        self._mpv.command("set_property", "pause", False)
        self._mpv.command("set_property", "cache", "yes")
        self._mpv.command("set_property", "demuxer-max-bytes", 512 * 1024 * 1024)
        self._mpv.command("set_property", "demuxer-max-back-bytes", 512 * 1024 * 1024)
        self._mpv.command("set_property", "cache-secs", 36000)
        self._mpv.command("observe_property", self._OBS_TIME_POS, "time-pos")
        self._mpv.command("loadfile", url)

        self._active = True
        self._tick_timer.start()
        self._event_timer.start()
        self._cache_timer.start()
        self.state_changed.emit("playing")
        logger.info("[Radio] Playing: %s", station_name)
        return True

    def set_volume(self, volume: float) -> None:
        if self._mpv and self._active:
            try:
                self._mpv.command("set_property", "volume", int(volume * 100))
            except Exception:
                pass

    def get_volume(self) -> float:
        """Return the current mpv volume (0.0-1.0). Defaults to 1.0."""
        if self._mpv and self._active:
            try:
                v = self._mpv.get_property("volume")
                if v is not None:
                    return float(v) / 100.0
            except Exception:
                pass
        return 1.0

    def pause(self) -> None:
        if self._mpv and self._active:
            try:
                self._mpv.command("set_property", "pause", True)
                self.state_changed.emit("paused")
            except Exception:
                pass

    def resume(self) -> None:
        if self._mpv and self._active:
            try:
                self._mpv.command("set_property", "pause", False)
                self.state_changed.emit("playing")
            except Exception:
                pass

    def seek(self, position_ms: int) -> None:
        if not self._mpv or not self._active:
            return
        try:
            self._mpv.command("seek", position_ms / 1000.0, "absolute")
            self._position_ms = position_ms
            # Radio is a live stream, so seek is generally a no-op, but emit
            # Seeked anyway for MPRIS spec compliance.
            self.seeked.emit(self._position_ms)
        except Exception:
            pass

    def stop(self, emit_state: bool = True):
        self._tick_timer.stop()
        self._event_timer.stop()
        self._cache_timer.stop()
        if self._mpv:
            try:
                self._mpv.command("stop")
            except Exception:
                pass
            try:
                self._mpv.shutdown()
            except Exception:
                pass
            self._mpv = None
        self._active = False
        self._station_url = ""
        self._current_song = ""
        self._current_artist = ""
        self._stream_title = ""
        self._position_ms = 0
        self._behind_ms = 0
        self._cache_duration_ms = 0
        self._play_start_time = 0.0
        self._has_initial_position = False
        if emit_state:
            self.state_changed.emit("stopped")
        logger.info("[Radio] Stopped")

    def _on_tick(self):
        if not self._mpv or not self._active:
            return
        try:
            events = self._mpv.drain_events()
            for ev in events:
                self._handle_event(ev)
        except Exception:
            pass

    def _handle_event(self, ev: dict) -> None:
        name = ev.get("event")
        if name == "property-change":
            prop = ev.get("name")
            data = ev.get("data")
            if prop == "time-pos" and data is not None:
                self._position_ms = int(data * 1000)
                if not self._has_initial_position and data >= 0:
                    self._has_initial_position = True
                    self._play_start_time = time.time()
                self._emit_position()

    def _poll_cache_state(self):
        if not self._mpv or not self._active:
            return
        try:
            cache_dur = self._mpv.get_property("demuxer-cache-duration")
            if cache_dur is not None:
                self._cache_duration_ms = int(cache_dur * 1000)
        except Exception:
            pass

    def _emit_position(self):
        """Compute and emit position_changed with (position_ms, behind_ms)."""
        if not self._has_initial_position or self._play_start_time <= 0:
            return
        elapsed_ms = int((time.time() - self._play_start_time) * 1000)
        live_edge = max(elapsed_ms, self._position_ms)
        behind = live_edge - self._position_ms
        if behind < 200:
            behind = 0
        self._behind_ms = behind
        self.position_changed.emit(self._position_ms, self._behind_ms)

    def _parse_icy_metadata(self, raw: str) -> tuple:
        """Parse ICY metadata, handling both simple text and XML-attribute blobs.
        Returns (artist, song)."""
        if not raw:
            return ("", "")
        # Try to extract title="..." and artist="..." attributes (iHeart, etc.)
        title_match = re.search(r'title="([^"]*)"', raw)
        artist_match = re.search(r'artist="([^"]*)"', raw)
        if title_match:
            song = title_match.group(1).strip()
            artist = artist_match.group(1).strip() if artist_match else ""
            if song:
                if not artist:
                    parts = song.split(" - ", 1)
                    if len(parts) == 2:
                        return (parts[0].strip(), parts[1].strip())
                return (artist, song)
        # Try text="..." attribute with "Artist - text="Song" format
        text_match = re.search(r'text="([^"]*)"', raw)
        if text_match:
            text = text_match.group(1).strip()
            if text:
                # Extract artist from prefix before " - text="
                prefix = raw.split(" - text=", 1)
                artist = prefix[0].strip() if len(prefix) == 2 else ""
                # Skip station IDs (no real song info)
                if not artist and text.lower() in ("", "unknown"):
                    return ("", "")
                return (artist, text)
        # Simple "Artist - Song" format
        parts = raw.split(" - ", 1)
        if len(parts) == 2:
            return (parts[0].strip(), parts[1].strip())
        return ("", raw.strip())

    def _poll_metadata(self):
        if not self._mpv or not self._active:
            return
        try:
            meta = self._mpv.get_property("metadata")
            if meta and isinstance(meta, dict):
                icy_title = meta.get("icy-title", "")
                stream_title = meta.get("StreamTitle", "")
                title = icy_title or stream_title or ""
                if title and title != self._stream_title:
                    self._stream_title = title
                    artist, song = self._parse_icy_metadata(title)
                    self._current_artist = artist
                    self._current_song = song
                    logger.info("[Radio] Raw: %s", title[:200])
                    logger.info("[Radio] Parsed: artist=%r song=%r", artist, song)
                    self.metadata_changed.emit(self.get_metadata())
        except Exception:
            pass
        try:
            af = self._mpv.get_property("audio-params")
            if af and isinstance(af, dict):
                self._bitrate = af.get("bitrate", 0) // 1000
        except Exception:
            pass

    def set_cover(self, url: str) -> None:
        """Set the current song/station cover URL (e.g. from a DuckDuckGo
        image lookup in the frontend). Re-emits metadata so MPRIS and the
        UI refresh the artwork."""
        url = url or ""
        if url == self._cover_url:
            return
        self._cover_url = url
        self.metadata_changed.emit(self.get_metadata())

    def get_metadata(self) -> dict:
        return {
            "station_name": self._station_name,
            "station_url": self._station_url,
            "song": self._current_song,
            "artist": self._current_artist,
            "bitrate": self._bitrate,
            "cover_url": self._cover_url,
        }

    @property
    def is_active(self) -> bool:
        return self._active
