"""Wake Alarm Service — dedicated mpv instance for wake alarms.

Completely separate from AudioService / RadioService / AudiobookAudioService.
Owns the list of wake alarms, pre-spawns an idle mpv while any are armed, and
plays the alarm's source at its volume when one fires. The bridge orchestrates
stopping other audio + showing the dismiss popup; this service only handles
the wake audio itself.

Alarm entries:
  {id, kind: "at"|"in", target: "HH:MM" (at) | remaining_ms/armed_at (in),
   fade_ms, volume, source_type, source_data, days: [1..7] or [],
   resume_music: bool, armed: bool}
days = ISO weekday numbers (1=Mon..7=Sun); empty means one-shot.
"""

import datetime
import json
import logging
import math
import os
import tempfile
import time
from typing import Optional

from PyQt6.QtCore import QObject, pyqtSignal, QTimer
from app.mpv_process import MpvProcess

logger = logging.getLogger(__name__)


class WakeService(QObject):
    """Dedicated mpv instance for wake alarm playback."""

    wake_fired = pyqtSignal(str)   # entry JSON (bridge orchestrates + shows popup)
    alarms_changed = pyqtSignal()  # entries changed - persist + refresh UI

    def __init__(self, parent=None):
        super().__init__(parent)
        self._mpv: Optional[MpvProcess] = None
        self._entries: list[dict] = []
        self._active_entry: Optional[dict] = None  # currently playing wake
        self._preview_active: bool = False          # preview playing on the wake mpv
        self._fade_timer = QTimer(self)
        self._fade_timer.setInterval(50)
        self._fade_timer.timeout.connect(self._fade_tick)
        self._fade_elapsed = 0.0
        self._fade_duration = 0.0
        self._fade_target_vol = 0.5

        self._check_timer = QTimer(self)
        self._check_timer.setInterval(1000)
        self._check_timer.timeout.connect(self._check_fires)
        self._check_timer.start()

    # ── Entry management ─────────────────────────────────────────────

    def load_wake_entries(self, entries: list) -> None:
        self._entries = []
        for e in (entries or []):
            d = dict(e)
            if d.get("armed"):
                self._compute_next_fire(d)
            else:
                d["next_fire"] = None
            self._entries.append(d)
        if self._has_armed_song():
            self._ensure_mpv()

    def _has_armed_song(self) -> bool:
        """True when any armed wake alarm uses the custom-song source (the only
        source that needs the dedicated wake mpv)."""
        return any(
            e.get("armed") and e.get("source_type") == "song"
            for e in self._entries
        )

    def upsert_wake_entry(self, entry: dict) -> None:
        eid = entry.get("id")
        for i, e in enumerate(self._entries):
            if e.get("id") == eid:
                self._entries[i] = dict(entry)
                self._entries[i]["armed"] = bool(entry.get("armed"))
                self._rearm(self._entries[i])
                self.alarms_changed.emit()
                if self._has_armed_song():
                    self._ensure_mpv()
                return
        new = dict(entry)
        new["armed"] = bool(entry.get("armed"))
        self._rearm(new)
        self._entries.append(new)
        self.alarms_changed.emit()
        if self._has_armed_song():
            self._ensure_mpv()

    def set_wake_armed(self, eid: str, armed: bool) -> None:
        for e in self._entries:
            if e.get("id") == eid:
                e["armed"] = bool(armed)
                self._rearm(e)
                self.alarms_changed.emit()
                if self._has_armed_song():
                    self._ensure_mpv()
                self._maybe_stop_mpv()
                return

    def delete_wake_entry(self, eid: str) -> None:
        self._entries = [e for e in self._entries if e.get("id") != eid]
        if self._active_entry and self._active_entry.get("id") == eid:
            self.stop_playback()
        self.alarms_changed.emit()
        self._maybe_stop_mpv()

    def get_wake_entries(self) -> list:
        out = []
        for e in self._entries:
            d = dict(e)
            d.pop("next_fire", None)
            out.append(d)
        return out

    def _rearm(self, entry: dict) -> None:
        if entry.get("armed"):
            # A re-armed "in" timer starts its full duration from now; using a
            # stale armed_at would put next_fire in the past and fire instantly.
            if entry.get("kind") == "in":
                entry["armed_at"] = time.time()
            self._compute_next_fire(entry)
        else:
            entry["next_fire"] = None

    def _compute_next_fire(self, entry: dict) -> None:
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

    # ── Fire checks ──────────────────────────────────────────────────

    def _check_fires(self) -> None:
        fired = []
        for entry in self._entries:
            if not entry.get("armed"):
                continue
            nf = entry.get("next_fire")
            if nf is None:
                self._compute_next_fire(entry)
                nf = entry.get("next_fire")
            if nf is not None and time.time() >= nf:
                fired.append(entry)
        for entry in fired:
            self._fire(entry)

    def _fire(self, entry: dict) -> None:
        if entry.get("days"):
            entry["armed"] = True
            self._compute_next_fire(entry)
        else:
            entry["armed"] = False
            entry["next_fire"] = None
        # If another wake is already playing, stop it first (overwrite).
        if self._active_entry:
            self.stop_playback()
        self.alarms_changed.emit()
        self.wake_fired.emit(json.dumps(entry))

    # ── Playback ─────────────────────────────────────────────────────

    def play(self, path: str, volume: float, fade_ms: int, loop: bool = False) -> None:
        """Play a source on the dedicated wake mpv (overwrites current)."""
        if not path:
            return
        if not self._ensure_mpv():
            return
        self.stop_playback()
        self._active_entry = {"path": path, "volume": volume, "fade_ms": fade_ms,
                             "loop": bool(loop)}
        self._mpv.set_property("loop-file", "inf" if loop else "no")
        self._mpv.command("loadfile", path, "replace", wait=False)
        self._mpv.set_property("pause", False)
        if fade_ms > 0:
            self._mpv.set_property("volume", 0)
            self._fade_elapsed = 0.0
            self._fade_duration = fade_ms / 1000.0
            self._fade_target_vol = max(0.0, min(1.0, volume))
            self._fade_timer.start()
        else:
            self._mpv.set_property("volume", int(max(0.0, min(1.0, volume)) * 100))

    def preview(self, path: str, volume: float, fade_ms: int = 0, loop: bool = False) -> None:
        """Play a source on the wake mpv for previewing (no alarm entry state).
        Volume + optional fade-in mirror what the alarm would do."""
        if not path:
            return
        if not self._ensure_mpv():
            return
        if self._active_entry or self._preview_active:
            self.stop_playback()
        self._preview_active = True
        self._mpv.set_property("loop-file", "inf" if loop else "no")
        self._mpv.command("loadfile", path, "replace", wait=False)
        self._mpv.set_property("pause", False)
        if fade_ms > 0:
            self._mpv.set_property("volume", 0)
            self._fade_elapsed = 0.0
            self._fade_duration = fade_ms / 1000.0
            self._fade_target_vol = max(0.0, min(1.0, volume))
            self._fade_timer.start()
        else:
            self._mpv.set_property("volume", int(max(0.0, min(1.0, volume)) * 100))

    def set_preview_volume(self, volume: float) -> None:
        """Change the preview volume live (cancels an in-progress fade)."""
        if not self._preview_active or self._mpv is None:
            return
        self._fade_timer.stop()
        self._mpv.set_property("volume", int(max(0.0, min(1.0, float(volume))) * 100))

    def stop_preview(self) -> None:
        """Stop an active preview (pauses + unloads the wake mpv)."""
        if not self._preview_active:
            return
        self.stop_playback()

    def _fade_tick(self) -> None:
        self._fade_elapsed += 0.05
        progress = min(1.0, self._fade_elapsed / max(0.05, self._fade_duration))
        vol = int(self._fade_target_vol * math.sqrt(progress) * 100)
        if self._mpv:
            self._mpv.set_property("volume", vol)
        if progress >= 1.0:
            self._fade_timer.stop()

    def stop_playback(self) -> None:
        self._fade_timer.stop()
        if self._mpv:
            try:
                self._mpv.set_property("loop-file", "no")
                self._mpv.set_property("pause", True)
                self._mpv.command("loadfile", "", "replace", wait=False)
            except Exception:
                pass
        self._active_entry = None
        self._preview_active = False

    def dismiss(self) -> None:
        """User dismissed the alarm - stop playback and release the mpv."""
        self.stop_playback()
        self._maybe_stop_mpv()

    # ── mpv lifecycle ─────────────────────────────────────────────────

    def _ensure_mpv(self) -> bool:
        if self._mpv is not None:
            return True
        socket_path = os.path.join(tempfile.gettempdir(), "aria-mpv-wake")
        self._mpv = MpvProcess(socket_path=socket_path)
        if not self._mpv.start():
            self._mpv = None
            logger.error("[Wake] failed to start dedicated mpv")
            return False
        return True

    def _maybe_stop_mpv(self) -> None:
        if self._mpv is None:
            return
        if not self._has_armed_song() and not self._active_entry and not self._preview_active:
            try:
                self._mpv.shutdown()
            except Exception:
                pass
            self._mpv = None
