"""Audio-CD player: one CDDA reader feeding a shared ring-buffer stream."""

from __future__ import annotations

import os
import random
import tempfile
import time
from typing import Optional
from urllib.parse import quote

from PyQt6.QtCore import QObject, QTimer, pyqtSignal

from app.cd.stream import get_stream
from app.mpv_process import MpvProcess


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _local_url(path: str) -> str:
    return "/local" + quote(str(path or ""), safe="/") if path else ""


class CDPlayer(QObject):
    """Play an audio CD from one read-ahead stream shared with the visualizer."""

    state_changed = pyqtSignal(str)          # loading|playing|paused|stopped|ended
    track_changed = pyqtSignal(dict)
    track_loaded = pyqtSignal(dict)          # MPRIS-compatible alias payload
    position_changed = pyqtSignal(int, int)  # (local_ms, duration_ms)
    seeked = pyqtSignal(int)                 # local_ms after a seek
    volume_changed = pyqtSignal(float)
    error = pyqtSignal(str)
    finished = pyqtSignal()

    def __init__(self, parent=None, http_port: int = 0):
        super().__init__(parent)
        self._mpv: Optional[MpvProcess] = None
        self._device = ""
        self._tracks: list[dict] = []
        self._meta: dict = {}
        self._toc_sig = ()
        self._index = 0
        self._active = False
        self._state = "stopped"
        self._volume = 0.5
        self._file_loaded = False
        self._awaiting_load = False
        self._autoplay = True
        self._load_started = 0.0
        self._settle_until = 0.0
        self._last_pos_ms = -1
        self._repeat = "off"
        self._shuffle = False
        self._shuffle_pool: list[int] = []
        self._shuffle_history: list[int] = []
        self._eq_gains: list[float] = []
        self._eq_enabled = False
        self._http_port = int(http_port or 0)
        self._stream_base_ms = 0
        self._stream_local_offset_ms = 0
        self._stream_id = 0
        self._file_mode = False
        self._file_tracks: list[dict] = []
        self._file_duration_ms = 0
        self._file_play_id = 0
        self._pending_seek_ms = 0

        self._tick_timer = QTimer(self)
        self._tick_timer.setInterval(200)
        self._tick_timer.timeout.connect(self._on_tick)

    # ── Properties ────────────────────────────────────────────────────

    @property
    def is_active(self) -> bool:
        return self._active

    @property
    def state(self) -> str:
        return self._state

    @property
    def current_index(self) -> int:
        return self._index

    def get_volume(self) -> float:
        return self._volume

    def set_http_port(self, port: int) -> None:
        self._http_port = int(port or 0)

    # ── Public control ────────────────────────────────────────────────

    def play(
        self,
        device: str,
        index: int,
        tracks: list[dict],
        meta: Optional[dict] = None,
        volume: Optional[float] = None,
    ) -> bool:
        """Start (or reuse) the CD player and play a track."""
        tracks = [t for t in (tracks or []) if isinstance(t, dict)]
        if not device or not tracks:
            self.error.emit("No audio CD tracks available.")
            return False
        if not self._http_port:
            self.error.emit("The local audio stream server is not available.")
            return False

        sig = tuple(
            (int(t.get("number") or 0), int(t.get("start_lba") or 0))
            for t in tracks
        )
        if volume is not None:
            self._volume = _clamp(float(volume), 0.0, 1.0)

        if self._active and self._mpv and device == self._device and sig == self._toc_sig:
            self._tracks = tracks
            self._meta = meta or {}
            self._index = max(0, min(int(index), len(tracks) - 1))
            self._reset_shuffle_pool()
            self._set_mpv_volume()
            self.play_index(self._index, 0, autoplay=True)
            return True

        self.stop(emit_state=False)
        self._device = device
        self._tracks = tracks
        self._meta = meta or {}
        self._toc_sig = sig
        self._index = max(0, min(int(index), len(tracks) - 1))

        socket_path = os.path.join(tempfile.gettempdir(), "aria-cd-mpv")
        self._mpv = MpvProcess(socket_path=socket_path)
        if not self._mpv.start():
            self.error.emit("Could not start the CD audio player.")
            self._mpv = None
            self._state = "stopped"
            self.state_changed.emit(self._state)
            return False

        self._active = True
        self._file_loaded = False
        self._awaiting_load = True
        self._load_started = time.time()
        self._settle_until = time.time() + 1.0
        self._last_pos_ms = -1
        self._set_mpv_volume()
        self.volume_changed.emit(self._volume)
        self._reset_shuffle_pool()
        self._apply_eq()
        self._mpv.observe_property("time-pos")
        self._mpv.observe_property("pause")
        self._mpv.set_property("pause", True)
        self._tick_timer.start()

        if not self._restart_stream(self._index, 0, autoplay=True):
            self.error.emit("Could not start the CD audio stream.")
            self.stop(emit_state=False)
            self._state = "stopped"
            self.state_changed.emit(self._state)
            return False
        return True

    def play_files(self, tracks: list[dict], index: int = 0, autoplay: bool = True,
                   volume: Optional[float] = None) -> bool:
        """Play a list of local audio files as a CD-style queue."""
        tracks = [t for t in (tracks or []) if isinstance(t, dict) and t.get("file_path")]
        if not tracks:
            self.error.emit("No playable audio files on this disk.")
            return False
        if volume is not None:
            self._volume = _clamp(float(volume), 0.0, 1.0)
        self.stop(emit_state=False)
        self._file_mode = True
        self._file_tracks = tracks
        self._tracks = []
        self._meta = {}
        self._device = ""
        self._index = max(0, min(int(index), len(tracks) - 1))

        socket_path = os.path.join(tempfile.gettempdir(), "aria-cd-mpv")
        self._mpv = MpvProcess(socket_path=socket_path)
        if not self._mpv.start():
            self.error.emit("Could not start the MP3 CD player.")
            self._mpv = None
            self._file_mode = False
            self._state = "stopped"
            self.state_changed.emit(self._state)
            return False

        self._active = True
        self._file_loaded = False
        self._awaiting_load = True
        self._load_started = time.time()
        self._settle_until = time.time() + 1.0
        self._last_pos_ms = -1
        self._set_mpv_volume()
        self.volume_changed.emit(self._volume)
        self._reset_shuffle_pool()
        self._apply_eq()
        self._mpv.observe_property("time-pos")
        self._mpv.observe_property("pause")
        self._mpv.observe_property("duration")
        self._mpv.set_property("pause", True)
        self._tick_timer.start()
        return self._load_file(self._index, 0, autoplay=autoplay)

    def play_file_index(self, index: int, autoplay: bool = True) -> bool:
        if not self._file_mode or not self._file_tracks or not self._mpv:
            return False
        return self._load_file(index, 0, autoplay=autoplay)

    def reorder_files(self, tracks: list[dict], index: int) -> bool:
        """Apply a new play order for the mounted-file queue without touching
        the currently loaded audio."""
        if not self._file_mode:
            return False
        tracks = [t for t in (tracks or []) if isinstance(t, dict) and t.get("file_path")]
        if not tracks:
            return False
        self._file_tracks = tracks
        self._index = max(0, min(int(index), len(tracks) - 1))
        duration = int(tracks[self._index].get("duration_ms") or 0)
        if duration > 0:
            self._file_duration_ms = duration
        self._reset_shuffle_pool()
        return True

    def reorder_tracks(self, tracks: list[dict], index: int) -> bool:
        """Apply a new play order for an audio CD without restarting playback."""
        if self._file_mode or not self._active:
            return False
        tracks = [t for t in (tracks or []) if isinstance(t, dict) and int(t.get("number") or 0) > 0]
        if not tracks:
            return False
        self._tracks = tracks
        self._index = max(0, min(int(index), len(tracks) - 1))
        self._toc_sig = tuple(
            (int(t.get("number") or 0), int(t.get("start_lba") or 0))
            for t in tracks
        )
        self._reset_shuffle_pool()
        return True

    def _load_file(self, index: int, start_ms: int = 0, autoplay: bool = True) -> bool:
        if not self._file_mode or not self._file_tracks or not self._mpv:
            return False
        index = max(0, min(int(index), len(self._file_tracks) - 1))
        track = self._file_tracks[index]
        path = str(track.get("file_path") or "")
        if not path:
            self.error.emit("Missing audio file path.")
            return False
        self._index = index
        self._file_duration_ms = int(track.get("duration_ms") or 0)
        self._file_play_id += 1
        self._pending_seek_ms = max(0, int(start_ms))
        self._autoplay = bool(autoplay)
        self._file_loaded = False
        self._awaiting_load = True
        self._load_started = time.time()
        self._settle_until = time.time() + 0.8
        self._last_pos_ms = self._pending_seek_ms
        self._state = "loading"
        self.state_changed.emit(self._state)
        try:
            self._mpv.set_property("pause", True)
        except Exception:
            pass
        print(f"[CD] load file {path} (track={index + 1})")
        if not self._mpv.loadfile(path):
            self.error.emit("Could not open the selected audio file.")
            return False
        return True

    def _queue_tracks(self) -> list[dict]:
        return self._file_tracks if self._file_mode else self._tracks

    def play_index(self, index: int, start_ms: int = 0, autoplay: bool = True) -> None:
        if not self._active or not self._mpv:
            return
        if self._file_mode:
            self._load_file(index, max(0, int(start_ms)), autoplay=autoplay)
            return
        if not self._tracks:
            return
        index = max(0, min(int(index), len(self._tracks) - 1))
        self._restart_stream(index, max(0, int(start_ms)), autoplay=autoplay)

    def pause(self) -> None:
        if not self._active or not self._mpv:
            return
        self._mpv.set_property("pause", True)
        self._set_state("paused")

    def resume(self) -> None:
        if not self._active or not self._mpv:
            return
        self._mpv.set_property("pause", False)
        self._settle_until = time.time() + 0.2
        self._set_state("playing")

    def stop(self, emit_state: bool = True) -> None:
        self._tick_timer.stop()
        try:
            get_stream().stop()
        except Exception:
            pass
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
        self._file_loaded = False
        self._awaiting_load = False
        self._tracks = []
        self._file_tracks = []
        self._file_mode = False
        self._file_duration_ms = 0
        self._meta = {}
        self._toc_sig = ()
        self._index = 0
        self._stream_base_ms = 0
        self._stream_local_offset_ms = 0
        self._stream_id = 0
        self._last_pos_ms = -1
        self._state = "stopped"
        if emit_state:
            self.state_changed.emit(self._state)

    def next(self) -> None:
        if not self._active:
            return
        self._advance(manual=True)

    def prev(self) -> None:
        if not self._active:
            return
        tracks = self._queue_tracks()
        total = len(tracks)
        if total <= 0:
            return
        if self._shuffle:
            if self._shuffle_history:
                target = self._shuffle_history.pop()
                self._shuffle_pool.append(self._index)
            else:
                target = self._index
        elif self._index > 0:
            target = self._index - 1
        elif self._repeat == "all":
            target = total - 1
        else:
            target = 0
        if self._file_mode:
            self._load_file(target, 0, autoplay=True)
        else:
            self._restart_stream(target, 0, autoplay=True)

    def set_repeat(self, mode: str) -> None:
        mode = str(mode or "off").lower()
        if mode not in ("off", "one", "all"):
            mode = "off"
        self._repeat = mode

    def set_shuffle(self, enabled: bool) -> None:
        enabled = bool(enabled)
        if enabled == self._shuffle:
            return
        self._shuffle = enabled
        self._shuffle_history = []
        self._reset_shuffle_pool()

    def set_eq_gains(self, gains: list[float]) -> None:
        try:
            values = [float(v) for v in (gains or [])]
        except (TypeError, ValueError):
            values = []
        self._eq_gains = values[:10]
        if self._eq_enabled:
            self._apply_eq()

    def set_eq_enabled(self, enabled: bool) -> None:
        self._eq_enabled = bool(enabled)
        self._apply_eq()

    def _apply_eq(self) -> None:
        if not self._mpv:
            return
        try:
            if self._eq_enabled:
                gains = self._eq_gains or [0.0] * 10
                self._mpv.reapply_eq(gains)
            else:
                self._mpv.disable_eq()
        except Exception as exc:
            print(f"[CD] EQ apply failed: {exc}")

    def _reset_shuffle_pool(self) -> None:
        total = len(self._queue_tracks())
        self._shuffle_pool = [i for i in range(total) if i != self._index]
        random.shuffle(self._shuffle_pool)
        self._shuffle_history = []

    def _next_shuffle_index(self) -> int:
        if not self._shuffle_pool:
            if self._repeat == "all":
                self._reset_shuffle_pool()
            else:
                return -1
        if not self._shuffle_pool:
            return -1
        target = self._shuffle_pool.pop()
        self._shuffle_history.append(self._index)
        return target

    def _advance(self, manual: bool) -> None:
        total = len(self._queue_tracks())
        if total <= 0:
            self._finish()
            return
        if not manual and self._repeat == "one":
            target = self._index
        elif self._shuffle:
            target = self._next_shuffle_index()
        elif self._index + 1 < total:
            target = self._index + 1
        elif self._repeat == "all":
            target = 0
        else:
            target = -1
        if target < 0:
            self._finish()
        elif self._file_mode:
            self._load_file(target, 0, autoplay=True)
        else:
            self._restart_stream(target, 0, autoplay=True)

    def seek(self, position_ms: int) -> None:
        if not self._active or not self._mpv:
            return
        duration = self._track_duration_ms()
        local = max(0, int(position_ms))
        if duration > 0:
            local = min(local, duration)
        if self._file_mode:
            try:
                self._mpv.seek(local / 1000.0, "absolute")
            except Exception:
                pass
            self._settle_until = time.time() + 0.35
            self._last_pos_ms = local
            self.position_changed.emit(local, duration)
            self.seeked.emit(local)
            return
        autoplay = self._state != "paused"
        self._restart_stream(self._index, local, autoplay=autoplay)
        self.seeked.emit(local)

    def set_meta(self, meta: Optional[dict]) -> None:
        """Update album/track metadata while playing (lookup may finish after
        playback started). Re-emits the current track so the UI refreshes."""
        if not isinstance(meta, dict) or self._file_mode:
            return
        self._meta = meta
        if self._active and self._tracks and self._state in ("playing", "paused"):
            self.track_changed.emit(self._track_payload())

    def set_volume(self, volume: float) -> None:
        self._volume = _clamp(float(volume), 0.0, 1.0)
        self._set_mpv_volume()
        self.volume_changed.emit(self._volume)

    def update_file_covers(self, covers: dict) -> None:
        if not self._file_mode or not isinstance(covers, dict):
            return
        changed = False
        for track in self._file_tracks:
            path = str(track.get("file_path") or "")
            cover = str(covers.get(path) or "")
            if cover and track.get("cover_art_path") != cover:
                track["cover_art_path"] = cover
                changed = True

    # ── Stream internals ─────────────────────────────────────────────

    def _stream_url(self) -> str:
        return f"http://127.0.0.1:{self._http_port}/cd-stream?critical=1"

    def _restart_stream(self, index: int, local_ms: int, autoplay: bool) -> bool:
        if not self._tracks or not self._mpv:
            return False
        index = max(0, min(int(index), len(self._tracks) - 1))
        track = self._tracks[index]
        local_ms = max(0, int(local_ms))
        track_start = self._track_start_ms_for(index)
        target_abs = track_start + local_ms
        try:
            start_lba = int(float(track.get("start_lba") or 0)) + int(round(local_ms / 1000.0 * 75.0))
        except (TypeError, ValueError):
            start_lba = 0

        stream = get_stream()
        if not stream.start(self._device, start_lba):
            return False

        self._index = index
        self._stream_base_ms = target_abs
        self._stream_local_offset_ms = local_ms
        self._stream_id = stream.session
        self._autoplay = bool(autoplay)
        self._file_loaded = False
        self._awaiting_load = True
        self._load_started = time.time()
        self._settle_until = time.time() + 0.8
        self._last_pos_ms = local_ms
        self._state = "loading"
        self.state_changed.emit(self._state)
        try:
            self._mpv.set_property("pause", True)
        except Exception:
            pass
        url = self._stream_url() + "&start=0"
        print(f"[CD] load stream {url} (device={self._device}, track={index + 1})")
        if not self._mpv.loadfile(url):
            self.error.emit("Could not open the CD audio stream.")
            try:
                get_stream().stop()
            except Exception:
                pass
            return False
        return True

    def _set_mpv_volume(self) -> None:
        if self._mpv and self._active:
            try:
                # The shared slider is linear; music/radio mpv use the sqrt taper.
                tapered = max(0.0, min(1.0, self._volume)) ** 0.5
                self._mpv.set_property("volume", int(round(tapered * 100)))
            except Exception:
                pass

    def _set_state(self, state: str) -> None:
        if state != self._state:
            self._state = state
            self.state_changed.emit(state)

    def _track(self) -> Optional[dict]:
        tracks = self._queue_tracks()
        if 0 <= self._index < len(tracks):
            return tracks[self._index]
        return None

    def _track_start_ms_for(self, index: int) -> int:
        if 0 <= index < len(self._tracks):
            track = self._tracks[index]
            try:
                return max(0, int(float(track.get("start_lba") or 0) / 75.0 * 1000.0))
            except (TypeError, ValueError):
                return 0
        return 0

    def _track_start_ms(self) -> int:
        return self._track_start_ms_for(self._index)

    def _track_duration_ms_for(self, index: int) -> int:
        if self._file_mode:
            if index == self._index and self._file_duration_ms > 0:
                return self._file_duration_ms
            tracks = self._file_tracks
            if 0 <= index < len(tracks):
                try:
                    return max(0, int(tracks[index].get("duration_ms") or 0))
                except (TypeError, ValueError):
                    return 0
            return 0
        if not (0 <= index < len(self._tracks)):
            return 0
        track = self._tracks[index]
        try:
            duration = int(track.get("duration_ms") or 0)
        except (TypeError, ValueError):
            duration = 0
        if duration > 0:
            return duration
        if index + 1 < len(self._tracks):
            nxt = self._tracks[index + 1]
            try:
                nxt_start = int(float(nxt.get("start_lba") or 0) / 75.0 * 1000.0)
            except (TypeError, ValueError):
                return 0
            return max(0, nxt_start - self._track_start_ms_for(index))
        return 0

    def _track_duration_ms(self) -> int:
        return self._track_duration_ms_for(self._index)

    def _set_stream_playhead(self, stream_ms: int) -> None:
        try:
            get_stream().set_playhead(int(max(0, stream_ms) * 176.4))
        except Exception:
            pass

    def _apply_pending(self) -> None:
        if not self._mpv or not self._active:
            return
        self._awaiting_load = False
        if self._file_mode:
            if self._pending_seek_ms > 0:
                try:
                    self._mpv.seek(self._pending_seek_ms / 1000.0, "absolute")
                except Exception:
                    pass
            try:
                duration = self._mpv.get_property("duration")
                if duration:
                    self._file_duration_ms = int(float(duration) * 1000)
            except Exception:
                pass
            self._mpv.set_property("pause", not self._autoplay)
            self._settle_until = time.time() + 0.6
            self._last_pos_ms = self._pending_seek_ms
            self._set_state("playing" if self._autoplay else "paused")
            payload = self._track_payload()
            self.track_changed.emit(payload)
            self.track_loaded.emit(payload)
            self.position_changed.emit(self._pending_seek_ms, self._track_duration_ms())
            return
        self._set_stream_playhead(0)
        self._mpv.set_property("pause", not self._autoplay)
        self._settle_until = time.time() + 0.6
        self._last_pos_ms = self._stream_local_offset_ms
        self._set_state("playing" if self._autoplay else "paused")
        payload = self._track_payload()
        self.track_changed.emit(payload)
        self.track_loaded.emit(payload)
        self.position_changed.emit(self._stream_local_offset_ms, self._track_duration_ms())

    def _track_payload(self) -> dict:
        track = self._track() or {}
        if self._file_mode:
            file_path = str(track.get("file_path") or "")
            cover_path = str(track.get("cover_art_path") or "")
            return {
                "index": self._index,
                "number": self._index + 1,
                "title": str(track.get("title") or ""),
                "artist": str(track.get("artist") or ""),
                "album": str(track.get("album") or ""),
                "album_artist": str(track.get("album_artist") or track.get("artist") or ""),
                "cover_url": _local_url(cover_path),
                "duration_ms": self._track_duration_ms(),
                "start_ms": 0,
                "stream_id": self._file_play_id,
                "stream_url": "",
                "visualizer_url": _local_url(file_path),
                "path": file_path,
            }
        number = int(track.get("number") or 0)
        track_meta = {}
        if self._meta.get("found") and isinstance(self._meta.get("tracks"), dict):
            track_meta = self._meta["tracks"].get(str(number)) or {}
        return {
            "index": self._index,
            "number": number,
            "title": str(track_meta.get("title") or track.get("title") or f"Track {number}"),
            "artist": str(track_meta.get("artist") or self._meta.get("artist") or ""),
            "album": str(self._meta.get("album") or ""),
            "album_artist": str(self._meta.get("album_artist") or self._meta.get("artist") or ""),
            "cover_url": str(self._meta.get("cover_url") or ""),
            "duration_ms": self._track_duration_ms(),
            "start_ms": self._track_start_ms() - self._stream_base_ms,
            "stream_id": self._stream_id,
            "stream_url": f"http://127.0.0.1:{self._http_port}/cd-stream" if self._http_port else "",
            "visualizer_url": "",
            "path": f"cdda://{self._device}#{number}" if self._device else "",
        }

    def _handle_time(self, seconds: Optional[float]) -> None:
        if seconds is None:
            return
        if self._file_mode:
            local = max(0, int(float(seconds) * 1000))
            duration = self._track_duration_ms()
            if duration > 0:
                local = min(local, duration)
            if local != self._last_pos_ms:
                self._last_pos_ms = local
                self.position_changed.emit(local, duration)
            return
        abs_ms = self._stream_base_ms + int(float(seconds) * 1000)
        total = len(self._tracks)
        index = self._index
        while index + 1 < total and abs_ms >= self._track_start_ms_for(index + 1):
            index += 1
        while index > 0 and abs_ms < self._track_start_ms_for(index):
            index -= 1
        if index != self._index:
            self._index = index
            self._last_pos_ms = -1
            payload = self._track_payload()
            self.track_changed.emit(payload)
            self.track_loaded.emit(payload)

        duration = self._track_duration_ms()
        self._set_stream_playhead(abs_ms - self._stream_base_ms)
        local = abs_ms - self._track_start_ms()
        if local < 0:
            local = 0
        if duration > 0:
            local = min(local, duration)
        if local != self._last_pos_ms:
            self._last_pos_ms = local
            self.position_changed.emit(local, duration)
        if (
            self._state == "playing"
            and duration > 0
            and time.time() >= self._settle_until
            and local >= duration - 300
        ):
            if self._repeat == "one" or self._shuffle or (
                self._repeat == "all" and self._index == total - 1
            ):
                self._advance(manual=False)

    def _on_tick(self) -> None:
        if not self._active or not self._mpv:
            return
        try:
            events = self._mpv.drain_events()
        except Exception:
            events = []
        for event in events:
            name = event.get("event")
            if name == "file-loaded":
                print(f"[CD] stream loaded ({self._device})")
                self._file_loaded = True
                if self._awaiting_load:
                    self._apply_pending()
            elif name == "end-file":
                # Ignore the old file's end event while a replacement stream
                # is still opening.
                if time.time() - self._load_started < 0.6:
                    continue
                if self._file_mode:
                    if self._state in ("loading", "playing", "paused"):
                        self._advance(manual=False)
                elif self._state in ("loading", "playing", "paused"):
                    self._finish()
            elif name == "property-change" and event.get("name") == "duration":
                if self._file_mode:
                    data = event.get("data")
                    if data:
                        self._file_duration_ms = int(float(data) * 1000)
            elif name == "property-change" and event.get("name") == "time-pos":
                data = event.get("data")
                if data is None:
                    continue
                if not self._file_loaded:
                    if time.time() - self._load_started < 0.6:
                        continue
                    self._file_loaded = True
                    if self._awaiting_load:
                        self._apply_pending()
                self._handle_time(data)
            elif name == "property-change" and event.get("name") == "pause":
                if not self._file_loaded:
                    continue
                paused = bool(event.get("data"))
                if not paused:
                    if self._state in ("loading", "paused"):
                        self._set_state("playing")
                elif self._state == "playing":
                    self._set_state("paused")

        if self._state == "loading" and not self._file_loaded:
            if time.time() - self._load_started > 15.0:
                print(f"[CD] stream load timed out for {self._device}")
                self.error.emit("Timed out opening the CD audio stream.")
                self.stop(emit_state=False)
                self._state = "stopped"
                self.state_changed.emit(self._state)
                self.finished.emit()

    def _finish(self) -> None:
        self.finished.emit()
        self.stop(emit_state=False)
        self._state = "ended"
        self.state_changed.emit(self._state)
