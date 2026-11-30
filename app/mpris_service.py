"""MPRIS2 D-Bus service — exposes playback controls to the Linux desktop.

Fully portable: built on a vendored copy of `jeepney` (pure-Python D-Bus
client library, no C extensions) shipped in app/vendor/jeepney. Nothing
needs to be installed on the host system beyond the standard library —
no dbus-python, no libdbus dev headers, no PyQt D-Bus bindings.

D-Bus I/O runs on a background thread (jeepney's threading integration).
Because AudioService/Qt objects generally expect to be touched from the
Qt main thread, incoming D-Bus method calls are marshalled onto the main
thread via Qt signals (PyQt6's queued connections handle this safely)
before they touch playback state. Property reads (Get/GetAll) are served
directly from the D-Bus thread since they only read simple, effectively-
atomic attributes.

A single well-known bus name is published:
  • org.mpris.MediaPlayer2.aria  → the canonical player

The service follows whatever Aria is currently playing (music by default,
switching to audiobook/radio when those become active), so desktop media
widgets have exactly one "Aria" player to bind to.

Notes on spec compliance:
  • PropertiesChanged is emitted on org.freedesktop.DBus.Properties (the
    interface the spec defines it on) — NOT on the MPRIS Player interface.
    Emitting it on the wrong interface silently breaks every desktop
    widget, because clients subscribe via a match rule on
    org.freedesktop.DBus.Properties.
  • mpris:trackid uses the /org/aria/track/... namespace. Paths starting
    with /org/mpris are reserved by the spec.
  • SetPosition validates the TrackId (stale seeks are ignored).
  • Seek beyond the end of the track behaves like Next.
"""

import hashlib
import logging
import os
import secrets
import string
import sys
import threading
from pathlib import Path

# ---- Vendor jeepney (pure-Python D-Bus, no system deps) -------------------
_VENDOR_DIR = os.path.join(os.path.dirname(__file__), "vendor")
if _VENDOR_DIR not in sys.path:
    sys.path.insert(0, _VENDOR_DIR)

from jeepney import HeaderFields, MessageType, new_method_return, new_error, new_signal
from jeepney.low_level import Message
from jeepney.bus_messages import DBus, DBusNameFlags, message_bus
from jeepney.io.threading import (
    open_dbus_connection, DBusRouter, Proxy, ReceiveStopped,
)

from PyQt6.QtCore import QObject, QTimer, pyqtSignal
from PyQt6.QtWidgets import QApplication

from app.library import get_song_by_path
from app.audiobook_scanner import get_audiobook_by_chapter_path
from app.radio_service import RadioService
from app.audiobook_audio_service import AudiobookAudioService

logger = logging.getLogger(__name__)

# ── Persistent instance id (per-user, generated once) ───────────────────
# Stored in the XDG state dir so the bus name stays stable across restarts;
# desktop widgets reattach to the same service.
from app.paths import MPRIS_INSTANCE_FILE as _MPRIS_INSTANCE_FILE
_MPRIS_INSTANCE_DIR = _MPRIS_INSTANCE_FILE.parent
_INSTANCE_ID_ALPHABET = string.ascii_lowercase + string.digits

def _load_or_create_instance_id() -> str:
    """Read the persistent instance id from disk, or generate+write a new one."""
    try:
        if _MPRIS_INSTANCE_FILE.exists():
            text = _MPRIS_INSTANCE_FILE.read_text(encoding="utf-8").strip()
            if text and all(c in _INSTANCE_ID_ALPHABET for c in text):
                return text
    except Exception as e:
        logger.warning("MPRIS: could not read instance id file: %s", e)
    new_id = "".join(secrets.choice(_INSTANCE_ID_ALPHABET) for _ in range(8))
    try:
        _MPRIS_INSTANCE_DIR.mkdir(parents=True, exist_ok=True)
        _MPRIS_INSTANCE_FILE.write_text(new_id, encoding="utf-8")
    except Exception as e:
        logger.warning("MPRIS: could not write instance id file: %s", e)
    return new_id


_INSTANCE_ID = _load_or_create_instance_id()


def _bus_name(kind: str) -> str:
    """Compute the MPRIS bus name for a given media kind.

    kind ∈ {"primary", "instance", "audiobook", "radio"}.
    The "primary" service uses the canonical org.mpris.MediaPlayer2.aria
    bus name (no instance suffix) so desktop widgets auto-bind to it
    when Aria is the only player running. The three suffixed services
    exist for explicit per-kind control.
    Format for the suffixed kinds: org.mpris.MediaPlayer2.aria.<kind>.<id>
    — the trailing id disambiguates concurrent Aria instances while
    remaining stable across restarts.
    """
    if kind == "primary":
        return "org.mpris.MediaPlayer2.aria"
    return f"org.mpris.MediaPlayer2.aria.{kind}.{_INSTANCE_ID}"


MPRIS_OBJECT = "/org/mpris/MediaPlayer2"
MPRIS_ROOT = "org.mpris.MediaPlayer2"
MPRIS_PLAYER = "org.mpris.MediaPlayer2.Player"
MPRIS_PROPS = "org.freedesktop.DBus.Properties"
INTROSPECTABLE = "org.freedesktop.DBus.Introspectable"
USEC_PER_MSEC = 1000

# Fallback cover art when a track/station has none: Aria's CD placeholder
# (icons/CD.svg) at the project root. Served to desktop widgets via mpris:artUrl
# so they display something instead of a blank. If the file is missing we
# simply omit artUrl (same as today) rather than emit a broken URL.
_PLACEHOLDER_COVER = Path(__file__).resolve().parent.parent / "icons" / "CD.svg"
_PLACEHOLDER_COVER_URI = "file://" + str(_PLACEHOLDER_COVER) if _PLACEHOLDER_COVER.exists() else None

_AUDIO_EXTS = {".mp3", ".flac", ".wav", ".ogg", ".oga", ".m4a", ".aac", ".wma",
               ".opus", ".m4b", ".aiff", ".aif", ".ape", ".tta", ".tak", ".wv",
               ".mka", ".w64", ".caf", ".mp1", ".mp2", ".spx", ".dsf"}


def _strip_audio_ext(name: str) -> str:
    """Strip a trailing audio file extension (e.g. '.m4b') from a name,
    so audiobook titles don't show up as 'booktitle.m4b'."""
    if not name:
        return name
    stem, ext = os.path.splitext(name)
    if ext.lower() in _AUDIO_EXTS:
        return stem
    return name

# Human-readable labels for the Identity property. Lets desktop widgets
# tell at a glance which surface they're controlling when multiple Aria
# bus names are visible. The "primary" kind has no suffix — desktop
# widgets show the Identity as-is.
_KIND_LABEL = {
    "primary": "Aria",
    "instance": "Music",
    "audiobook": "Audiobook",
    "radio": "Radio",
}

# D-Bus type signature for each property, used to wrap values as variants
# (jeepney represents a variant as a plain (signature, value) tuple).
_ROOT_SIG = {
    "Identity": "s",
    "DesktopEntry": "s",
    "SupportedUriSchemes": "as",
    "SupportedMimeTypes": "as",
    "HasTrackList": "b",
    "CanQuit": "b",
    "CanRaise": "b",
}
_PLAYER_SIG = {
    "PlaybackStatus": "s",
    "LoopStatus": "s",
    "Rate": "d",
    "Shuffle": "b",
    "Metadata": "a{sv}",
    "Volume": "d",
    "Position": "x",
    "MinimumRate": "d",
    "MaximumRate": "d",
    "CanGoNext": "b",
    "CanGoPrevious": "b",
    "CanPlay": "b",
    "CanPause": "b",
    "CanSeek": "b",
    "CanControl": "b",
}

_INTROSPECT_XML = """<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd">
<node>
  <interface name="org.freedesktop.DBus.Introspectable">
    <method name="Introspect">
      <arg name="xml_data" type="s" direction="out"/>
    </method>
  </interface>
  <interface name="org.freedesktop.DBus.Properties">
    <method name="Get">
      <arg name="interface_name" type="s" direction="in"/>
      <arg name="property_name" type="s" direction="in"/>
      <arg name="value" type="v" direction="out"/>
    </method>
    <method name="GetAll">
      <arg name="interface_name" type="s" direction="in"/>
      <arg name="properties" type="a{sv}" direction="out"/>
    </method>
    <method name="Set">
      <arg name="interface_name" type="s" direction="in"/>
      <arg name="property_name" type="s" direction="in"/>
      <arg name="value" type="v" direction="in"/>
    </method>
    <signal name="PropertiesChanged">
      <arg name="interface_name" type="s"/>
      <arg name="changed_properties" type="a{sv}"/>
      <arg name="invalidated_properties" type="as"/>
    </signal>
  </interface>
  <interface name="org.mpris.MediaPlayer2">
    <method name="Raise"/>
    <method name="Quit"/>
    <property name="CanQuit" type="b" access="read"/>
    <property name="CanRaise" type="b" access="read"/>
    <property name="HasTrackList" type="b" access="read"/>
    <property name="Identity" type="s" access="read"/>
    <property name="DesktopEntry" type="s" access="read"/>
    <property name="SupportedUriSchemes" type="as" access="read"/>
    <property name="SupportedMimeTypes" type="as" access="read"/>
  </interface>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="Next"/>
    <method name="Previous"/>
    <method name="Pause"/>
    <method name="PlayPause"/>
    <method name="Stop"/>
    <method name="Play"/>
    <method name="Seek">
      <arg name="Offset" type="x" direction="in"/>
    </method>
    <method name="SetPosition">
      <arg name="TrackId" type="o" direction="in"/>
      <arg name="Position" type="x" direction="in"/>
    </method>
    <method name="OpenUri">
      <arg name="Uri" type="s" direction="in"/>
    </method>
    <signal name="Seeked">
      <arg name="Position" type="x"/>
    </signal>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="LoopStatus" type="s" access="readwrite"/>
    <property name="Rate" type="d" access="readwrite"/>
    <property name="Shuffle" type="b" access="readwrite"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="Volume" type="d" access="readwrite"/>
    <property name="Position" type="x" access="read"/>
    <property name="MinimumRate" type="d" access="read"/>
    <property name="MaximumRate" type="d" access="read"/>
    <property name="CanGoNext" type="b" access="read"/>
    <property name="CanGoPrevious" type="b" access="read"/>
    <property name="CanPlay" type="b" access="read"/>
    <property name="CanPause" type="b" access="read"/>
    <property name="CanSeek" type="b" access="read"/>
    <property name="CanControl" type="b" access="read"/>
  </interface>
</node>"""


class MprisService(QObject):
    """Publishes MPRIS2 D-Bus interfaces for desktop media controls.

    Uses vendored jeepney for the D-Bus transport (pure Python, no system
    packages required). QObject signals bridge D-Bus calls, which arrive on
    a background thread, onto the Qt main thread before touching playback
    state.

    The `audio_service` is attached lazily via `set_service()`. When no
    service is attached (e.g. no audiobook loaded), the bus name is still
    registered and reports the appropriate "Stopped" / "no control"
    properties. This keeps the bus name stable so widgets don't
    disappear/reappear as services come and go.

    kind ∈ {"primary", "instance", "audiobook", "radio"}.

    The "primary" service registers as `org.mpris.MediaPlayer2.aria` (no
    suffix) and follows the currently active Aria service (music by
    default, switching to audiobook/radio when those become active). This
    is what desktop widgets auto-bind to. The three suffixed services
    are for explicit per-kind control.
    """

    # Internal cross-thread bridges: emitted from the D-Bus receiver thread,
    # handled on the Qt main thread (PyQt6 queues connections automatically
    # when emitter/receiver live on different threads).
    _do_next = pyqtSignal()
    _do_previous = pyqtSignal()
    _do_play = pyqtSignal()
    _do_pause = pyqtSignal()
    _do_playpause = pyqtSignal()
    _do_stop = pyqtSignal()
    _do_seek = pyqtSignal(object)
    _do_set_position = pyqtSignal(object)
    _do_set_volume = pyqtSignal(float)
    _do_set_shuffle = pyqtSignal(bool)
    _do_set_loop = pyqtSignal(str)
    _do_set_rate = pyqtSignal(float)

    def __init__(self, kind: str = "primary", on_next_prev=None,
                 on_shuffle_changed=None):
        super().__init__()
        if kind not in _KIND_LABEL:
            raise ValueError(f"MprisService: unknown kind {kind!r}")
        self._kind = kind
        self._bus_name_str = _bus_name(kind)
        self._on_next_prev = on_next_prev
        self._on_shuffle_changed = on_shuffle_changed

        # Cached state, kept in sync with the underlying audio service.
        # _playback_status is the single source of truth — it is updated
        # only from _on_state_changed (driven by the audio service's
        # state_changed signal) so we never race against the service.
        self._playback_status = "Stopped"
        self._metadata: dict = {}  # empty until track_loaded fires
        self._position_usec: int = 0
        self._shuffle: bool = False
        self._shuffle_timer: QTimer | None = None
        self._volume: float = 0.5
        self._rate: float = 1.0
        self._has_track: bool = False
        self._current_track_path: str = ""

        # The attached audio service (AudioService / AudiobookAudioService
        # / RadioService / None). When None, all property reads fall back
        # to the "no service attached" defaults.
        self._service = None

        # Re-entrancy guard for set_service so signal reconnection is
        # safe even if called from a signal handler.
        self._service_lock = threading.Lock()

        self._conn = None
        self._recv_thread = None
        self._stopping = threading.Event()
        # Cache for _get_property_value() — for properties that come from
        # the audio service, this lets us avoid re-querying the bridge on
        # every Get. Refreshed by signal handlers.
        self._service_has_volume_signal: bool = False
        self._service_has_repeat_signal: bool = False
        self._service_has_rate_signal: bool = False
        self._service_has_seeked_signal: bool = False
        self._service_has_track_loaded_signal: bool = False
        self._service_has_metadata_changed_signal: bool = False

        # Wire cross-thread bridges to the slots that actually touch state.
        self._do_next.connect(self._slot_next)
        self._do_previous.connect(self._slot_previous)
        self._do_play.connect(self._slot_play)
        self._do_pause.connect(self._slot_pause)
        self._do_playpause.connect(self._slot_playpause)
        self._do_stop.connect(self._slot_stop)
        self._do_seek.connect(self._slot_seek)
        self._do_set_position.connect(self._slot_set_position)
        self._do_set_volume.connect(self._slot_set_volume)
        self._do_set_shuffle.connect(self._slot_set_shuffle)
        self._do_set_loop.connect(self._slot_set_loop)
        self._do_set_rate.connect(self._slot_set_rate)

        self._start_dbus()
        logger.info("MPRIS:%s registered %s", kind, self._bus_name_str)

    # ── Service attachment ──

    def set_service(self, service) -> None:
        """Attach (or detach, if service is None) the audio service for
        this MprisService. Reconnects all signals so the MprisService
        always reflects the current service's state."""
        with self._service_lock:
            self._disconnect_service_signals()
            self._service = service
            if service is None:
                # Reset to detached defaults
                self._playback_status = "Stopped"
                self._metadata = {}
                self._position_usec = 0
                self._has_track = False
                self._current_track_path = ""
                self._service_has_volume_signal = False
                self._service_has_repeat_signal = False
                self._service_has_rate_signal = False
                self._service_has_seeked_signal = False
                self._service_has_track_loaded_signal = False
                self._service_has_metadata_changed_signal = False
                self._properties_changed(
                    "CanControl", "CanPlay", "CanPause", "CanSeek",
                    "CanGoNext", "CanGoPrevious", "PlaybackStatus",
                    "Metadata", "Position", "Volume", "Rate",
                    "LoopStatus", "Shuffle",
                )
                return
            self._connect_service_signals(service)
            # Pull initial state from the service
            self._playback_status = self._read_initial_state(service)
            self._volume = float(getattr(service, "_volume", 0.5))
            self._rate = float(getattr(service, "_speed", 1.0))
            self._has_track = bool(getattr(service, "_track_path", None)) \
                or bool(getattr(service, "_station_url", "")) \
                or bool(getattr(service, "_track_title", ""))
            # Initial metadata
            try:
                if isinstance(service, RadioService):
                    # RadioService: derive metadata from station_name + current
                    # song, including any cover found by the frontend.
                    station = getattr(service, "_station_name", "") or ""
                    song = getattr(service, "_current_song", "") or ""
                    artist = getattr(service, "_current_artist", "") or ""
                    cover = getattr(service, "_cover_url", "") or ""
                    if cover == "not-found":
                        cover = ""
                    # Use the station name as album; use the live song as title.
                    self._metadata = self._build_metadata(
                        "", song or station, artist, station, 0, cover or None
                    )
                else:
                    path = getattr(service, "_track_path", "") or ""
                    title = getattr(service, "_track_title", "") or ""
                    duration_ms = int(getattr(service, "_track_duration_ms", 0) or 0)
                    # Enrich from the music library or audiobook DB
                    # (dispatches on the attached service type).
                    title, artist, album, cover_path = self._lookup_track_metadata(
                        path, title, duration_ms
                    )
                    self._metadata = self._build_metadata(
                        path, title, artist, album, duration_ms, cover_path
                    )
            except Exception:
                self._metadata = {}
            self._properties_changed(
                "CanControl", "CanPlay", "CanPause", "CanSeek",
                "CanGoNext", "CanGoPrevious", "PlaybackStatus",
                "Metadata", "Volume", "Rate", "LoopStatus", "Shuffle",
            )

    def _read_initial_state(self, service) -> str:
        """Map the service's internal state string to an MPRIS PlaybackStatus."""
        state = getattr(service, "_state", None)
        if state is None:
            # RadioService uses _active bool instead of _state
            if getattr(service, "_active", False):
                return "Playing"
            return "Stopped"
        if state == "playing":
            return "Playing"
        if state == "paused":
            return "Paused"
        if state == "stopped" or state == "ended":
            return "Stopped"
        if state == "loading":
            return "Stopped"
        return "Stopped"

    def _disconnect_service_signals(self) -> None:
        svc = self._service
        if svc is None:
            return
        try:
            try: svc.state_changed.disconnect(self._on_state_changed)
            except (TypeError, RuntimeError): pass
            if self._service_has_track_loaded_signal:
                try: svc.track_loaded.disconnect(self._on_track_loaded)
                except (TypeError, RuntimeError): pass
            if self._service_has_metadata_changed_signal:
                try: svc.metadata_changed.disconnect(self._on_radio_metadata_changed)
                except (TypeError, RuntimeError): pass
            try: svc.position_changed.disconnect(self._on_position_changed)
            except (TypeError, RuntimeError): pass
            if self._service_has_repeat_signal:
                try: svc.repeat_mode_changed.disconnect(self._on_repeat_mode_changed)
                except (TypeError, RuntimeError): pass
            if self._service_has_volume_signal:
                try: svc.volume_changed.disconnect(self._on_volume_changed)
                except (TypeError, RuntimeError): pass
            if self._service_has_rate_signal:
                try: svc.rate_changed.disconnect(self._on_rate_changed)
                except (TypeError, RuntimeError): pass
            if self._service_has_seeked_signal:
                try: svc.seeked.disconnect(self._on_seeked_signal)
                except (TypeError, RuntimeError): pass
        except Exception as e:
            logger.debug("MPRIS:%s disconnect error: %s", self._kind, e)

    def _connect_service_signals(self, svc) -> None:
        svc.state_changed.connect(self._on_state_changed)
        self._service_has_track_loaded_signal = hasattr(svc, "track_loaded")
        if self._service_has_track_loaded_signal:
            try:
                svc.track_loaded.connect(self._on_track_loaded)
            except (TypeError, RuntimeError):
                self._service_has_track_loaded_signal = False
        # RadioService uses metadata_changed (no track_loaded)
        self._service_has_metadata_changed_signal = hasattr(svc, "metadata_changed")
        if self._service_has_metadata_changed_signal:
            try:
                svc.metadata_changed.connect(self._on_radio_metadata_changed)
            except (TypeError, RuntimeError):
                self._service_has_metadata_changed_signal = False
        if hasattr(svc, "position_changed"):
            try:
                # RadioService emits (pos_ms, behind_ms) — accept both arities
                svc.position_changed.connect(self._on_position_changed)
            except (TypeError, RuntimeError):
                pass
        self._service_has_repeat_signal = hasattr(svc, "repeat_mode_changed")
        if self._service_has_repeat_signal:
            svc.repeat_mode_changed.connect(self._on_repeat_mode_changed)
        self._service_has_volume_signal = hasattr(svc, "volume_changed")
        if self._service_has_volume_signal:
            svc.volume_changed.connect(self._on_volume_changed)
        self._service_has_rate_signal = hasattr(svc, "rate_changed")
        if self._service_has_rate_signal:
            svc.rate_changed.connect(self._on_rate_changed)
        self._service_has_seeked_signal = hasattr(svc, "seeked")
        if self._service_has_seeked_signal:
            svc.seeked.connect(self._on_seeked_signal)

    # ── D-Bus transport setup ──

    def _start_dbus(self):
        self._conn = open_dbus_connection(bus="SESSION")
        with DBusRouter(self._conn) as router:
            bus_proxy = Proxy(message_bus, router, timeout=10)
            bus_proxy.RequestName(
                self._bus_name_str, DBusNameFlags.replace_existing
            )

        self._recv_thread = threading.Thread(
            target=self._serve, name=f"mpris-dbus-{self._kind}", daemon=True
        )
        self._recv_thread.start()

    def stop(self):
        """Cleanly shut down the D-Bus connection. Call on app exit.

        Order matters: interrupt the connection first so the receiver
        thread wakes out of receive(), join it, and only then close the
        connection. Closing first would leave the receiver thread (or a
        router receiver) blocked in select() on a now-closed selector,
        which raises "I/O operation on closed epoll object".

        We do NOT call ReleaseName: the D-Bus daemon frees the name
        automatically when the connection closes (and on process exit),
        and RequestName uses replace_existing, so a new instance can
        claim the name regardless.
        """
        self._stopping.set()
        if self._conn is not None:
            try:
                self._conn.interrupt()
            except Exception:
                pass
        if self._recv_thread is not None:
            self._recv_thread.join(timeout=5)
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass

    def _send(self, message: Message):
        try:
            self._conn.send(message)
        except Exception as e:
            logger.warning("MPRIS:%s failed to send D-Bus message: %s", self._kind, e)

    def _serve(self):
        while True:
            try:
                msg = self._conn.receive()
            except ReceiveStopped:
                return
            except Exception as e:
                if self._stopping.is_set():
                    return
                logger.warning("MPRIS:%s receive error: %s", self._kind, e)
                continue

            if msg.header.message_type != MessageType.method_call:
                continue

            try:
                self._dispatch(msg)
            except Exception as e:
                logger.exception("MPRIS:%s error handling method call: %s", self._kind, e)
                try:
                    self._send(new_error(
                        msg, self._bus_name_str + ".Error.Internal",
                        "s", (str(e),),
                    ))
                except Exception:
                    pass

    def _dispatch(self, msg):
        fields = msg.header.fields
        interface = fields.get(HeaderFields.interface, "")
        member = fields.get(HeaderFields.member, "")

        if interface == INTROSPECTABLE and member == "Introspect":
            self._send(new_method_return(msg, "s", (_INTROSPECT_XML,)))
            return

        if interface == MPRIS_PROPS:
            self._dispatch_properties(msg, member)
            return

        if interface == MPRIS_ROOT:
            self._dispatch_root(msg, member)
            return

        if interface == MPRIS_PLAYER:
            self._dispatch_player(msg, member)
            return

        # Unknown interface — MPRIS clients sometimes probe without setting
        # an interface name explicitly for Player methods; fall back to
        # trying Player then Root.
        if member in ("Next", "Previous", "Pause", "PlayPause", "Stop", "Play",
                      "Seek", "SetPosition", "OpenUri"):
            self._dispatch_player(msg, member)
        elif member in ("Raise", "Quit"):
            self._dispatch_root(msg, member)
        else:
            self._send(new_error(msg, "org.freedesktop.DBus.Error.UnknownMethod",
                                  "s", (f"No such method {interface}.{member}",)))

    def _dispatch_properties(self, msg, member):
        if member == "Get":
            iface_name, prop_name = msg.body
            val = self._get_property_value(prop_name, iface_name)
            variant = self._wrap_variant(prop_name, val, iface_name)
            self._send(new_method_return(msg, "v", (variant,)))

        elif member == "GetAll":
            (iface_name,) = msg.body
            names = _ROOT_SIG.keys() if iface_name == MPRIS_ROOT else _PLAYER_SIG.keys()
            result = {}
            for name in names:
                val = self._get_property_value(name, iface_name)
                result[name] = self._wrap_variant(name, val, iface_name)
            self._send(new_method_return(msg, "a{sv}", (result,)))

        elif member == "Set":
            iface_name, prop_name, variant = msg.body
            _sig, value = variant
            # Apply first, then ack — so that an immediate Get after Set
            # returns the updated value.
            if iface_name == MPRIS_PLAYER:
                if prop_name == "LoopStatus":
                    mode_map = {"None": "off", "Track": "song", "Playlist": "playlist"}
                    self._do_set_loop.emit(mode_map.get(str(value), "off"))
                elif prop_name == "Shuffle":
                    self._do_set_shuffle.emit(bool(value))
                elif prop_name == "Volume":
                    self._do_set_volume.emit(float(value))
                elif prop_name == "Rate":
                    self._do_set_rate.emit(float(value))
            self._send(new_method_return(msg))
        else:
            self._send(new_error(msg, "org.freedesktop.DBus.Error.UnknownMethod",
                                  "s", (f"No such method Properties.{member}",)))

    def _dispatch_root(self, msg, member):
        if member == "Raise":
            # Bring the main Qt window to front
            self._send(new_method_return(msg))
            try:
                app = QApplication.instance()
                if app is not None:
                    for w in app.topLevelWidgets():
                        if w.isVisible():
                            if w.isMinimized():
                                w.showNormal()
                            w.raise_()
                            w.activateWindow()
                            break
            except Exception as e:
                logger.debug("MPRIS:%s Raise error: %s", self._kind, e)
        elif member == "Quit":
            self._send(new_method_return(msg))
            try:
                app = QApplication.instance()
                if app is not None:
                    app.quit()
            except Exception as e:
                logger.debug("MPRIS:%s Quit error: %s", self._kind, e)
        else:
            self._send(new_error(msg, "org.freedesktop.DBus.Error.UnknownMethod",
                                  "s", (f"No such method Root.{member}",)))

    def _dispatch_player(self, msg, member):
        if member == "Next":
            self._send(new_method_return(msg))
            self._do_next.emit()
        elif member == "Previous":
            self._send(new_method_return(msg))
            self._do_previous.emit()
        elif member == "Pause":
            self._send(new_method_return(msg))
            self._do_pause.emit()
        elif member == "PlayPause":
            self._send(new_method_return(msg))
            self._do_playpause.emit()
        elif member == "Stop":
            self._send(new_method_return(msg))
            self._do_stop.emit()
        elif member == "Play":
            self._send(new_method_return(msg))
            self._do_play.emit()
        elif member == "Seek":
            (offset_usec,) = msg.body
            self._send(new_method_return(msg))
            self._do_seek.emit(offset_usec)
        elif member == "SetPosition":
            track_id, position_usec = msg.body
            self._send(new_method_return(msg))
            # Pass the track id through so the main-thread slot can reject
            # "stale" seeks (TrackId not matching the current track).
            self._do_set_position.emit((track_id, position_usec))
        elif member == "OpenUri":
            # Per the MPRIS spec, OpenUri is optional. We don't support it.
            self._send(new_error(
                msg, "org.mpris.MediaPlayer2.Error.NotSupported",
                "s", ("OpenUri not supported",),
            ))
        else:
            self._send(new_error(msg, "org.freedesktop.DBus.Error.UnknownMethod",
                                  "s", (f"No such method Player.{member}",)))

    # ── Main-thread slots (safe to touch self._service / Qt state here) ──

    def _supports_skip(self) -> bool:
        """True when the attached service maps Next/Previous to a real
        tracklist (the music AudioService). Radio is a live stream and
        audiobooks have their own chapter model — neither has a tracklist,
        so Next/Previous are meaningless and forwarding them would advance
        the music queue while the audiobook/radio keeps playing."""
        svc = self._service
        if svc is None:
            return False
        return not isinstance(svc, (RadioService, AudiobookAudioService))

    def _slot_next(self):
        if not self._supports_skip():
            return
        if self._on_next_prev:
            self._on_next_prev("next")

    def _slot_previous(self):
        if not self._supports_skip():
            return
        if self._on_next_prev:
            self._on_next_prev("previous")

    def _slot_pause(self):
        svc = self._service
        if svc is None:
            return
        try:
            svc.pause()
        except Exception as e:
            logger.warning("MPRIS:%s pause failed: %s", self._kind, e)
        # Don't update self._playback_status here — _on_state_changed is
        # the single source of truth and will fire from the service's
        # state_changed signal.

    def _slot_playpause(self):
        svc = self._service
        if svc is None:
            return
        try:
            if self._playback_status == "Playing":
                svc.pause()
            else:
                # RadioService.resume() resumes the same station; its play()
                # takes (url, station_name, volume) to start a new one.
                if hasattr(svc, "resume"):
                    svc.resume()
                else:
                    svc.play()
        except Exception as e:
            logger.warning("MPRIS:%s playpause failed: %s", self._kind, e)

    def _slot_stop(self):
        svc = self._service
        if svc is None:
            return
        try:
            svc.stop()
        except Exception as e:
            logger.warning("MPRIS:%s stop failed: %s", self._kind, e)

    def _slot_play(self):
        svc = self._service
        if svc is None:
            return
        try:
            # RadioService.resume() resumes the same station; its play()
            # takes (url, station_name, volume) to start a new one.
            if hasattr(svc, "resume"):
                svc.resume()
            else:
                svc.play()
        except Exception as e:
            logger.warning("MPRIS:%s play failed: %s", self._kind, e)

    def _current_track_length_usec(self) -> int:
        """Track length in microseconds from the current metadata, or 0."""
        try:
            return int(self._metadata.get("mpris:length", ("x", 0))[1] or 0)
        except (TypeError, ValueError, IndexError):
            return 0

    def _slot_seek(self, offset_usec):
        svc = self._service
        if svc is None:
            return
        new_pos_usec = self._position_usec + offset_usec
        track_length_usec = self._current_track_length_usec()
        # Per the spec: seeking beyond the end of the track acts like Next.
        if track_length_usec > 0 and new_pos_usec >= track_length_usec:
            self._slot_next()
            return
        new_pos = max(0, new_pos_usec) // USEC_PER_MSEC
        try:
            svc.seek(new_pos)
        except Exception as e:
            logger.warning("MPRIS:%s seek failed: %s", self._kind, e)

    def _slot_set_position(self, payload):
        svc = self._service
        if svc is None:
            return
        track_id, position_usec = payload
        # Per the spec, SetPosition with a stale TrackId must be ignored.
        current_id = self._metadata.get("mpris:trackid", ("o", ""))[1] if self._metadata else ""
        if track_id and current_id and track_id != current_id:
            return
        if position_usec < 0:
            return
        try:
            svc.seek(position_usec // USEC_PER_MSEC)
        except Exception as e:
            logger.warning("MPRIS:%s setPosition failed: %s", self._kind, e)

    def _slot_set_volume(self, value):
        svc = self._service
        if svc is None:
            return
        try:
            svc.set_volume(value)
        except Exception as e:
            logger.warning("MPRIS:%s setVolume failed: %s", self._kind, e)
        if not self._service_has_volume_signal:
            self._volume = max(0.0, min(1.0, float(value)))
            self._properties_changed("Volume")

    def _slot_set_shuffle(self, value):
        # Widget-initiated shuffle. Aria's shuffle is a one-shot reorder of
        # the queue (no persistent "shuffle mode"), so turning it on shuffles
        # the queue and flashes the widget's shuffle button as confirmation.
        if not self._supports_skip():
            return
        if value:
            if self._on_shuffle_changed:
                self._on_shuffle_changed(True)
            self._flash_shuffle()
        else:
            self._cancel_shuffle_flash()
            self._shuffle = False
            self._properties_changed("Shuffle")

    def set_shuffle_external(self, value):
        """Reflect an in-app shuffle (the JS queue already reordered) to
        MPRIS clients: flash the shuffle button as confirmation."""
        if not self._supports_skip():
            return
        if value:
            self._flash_shuffle()
        else:
            self._cancel_shuffle_flash()
            self._shuffle = False
            self._properties_changed("Shuffle")

    def _flash_shuffle(self):
        """Set Shuffle=true and schedule it back to false after a short
        flash, so the widget briefly highlights the shuffle button."""
        self._shuffle = True
        self._properties_changed("Shuffle")
        if self._shuffle_timer is None:
            self._shuffle_timer = QTimer(self)
            self._shuffle_timer.setSingleShot(True)
            self._shuffle_timer.setInterval(1000)
            self._shuffle_timer.timeout.connect(self._on_shuffle_flash_end)
        self._shuffle_timer.start()

    def _on_shuffle_flash_end(self):
        self._shuffle = False
        self._properties_changed("Shuffle")

    def _cancel_shuffle_flash(self):
        if self._shuffle_timer is not None and self._shuffle_timer.isActive():
            self._shuffle_timer.stop()
        self._shuffle = False

    def _slot_set_loop(self, mode):
        svc = self._service
        if svc is None:
            return
        try:
            svc.set_repeat(mode)
        except Exception as e:
            logger.warning("MPRIS:%s setRepeat failed: %s", self._kind, e)
        # _on_repeat_mode_changed will fire PropertiesChanged("LoopStatus")
        # once the service's repeat_mode_changed signal emits.

    def _slot_set_rate(self, value):
        svc = self._service
        if svc is None:
            return
        # Music (AudioService) and audiobooks both expose set_speed; radio does
        # not. The hasattr guard below handles all three.
        if not hasattr(svc, "set_speed"):
            return
        try:
            svc.set_speed(value)
        except Exception as e:
            logger.warning("MPRIS:%s setRate failed: %s", self._kind, e)

    # ── Property helpers ──

    def _lookup_track_metadata(self, path, title, duration_ms):
        """Enrich a loaded track's metadata from the right database.

        Music chapter paths are looked up in the songs library; audiobook
        chapter paths are looked up in the audiobook DB (book title as the
        MPRIS title, chapter title as the artist, book cover as artUrl).

        Returns (title, artist, album, cover_path)."""
        artist = ""
        album = ""
        cover_path = None
        if not path:
            return title, artist, album, cover_path
        try:
            if isinstance(self._service, AudiobookAudioService):
                book = get_audiobook_by_chapter_path(path)
                if book:
                    book_title = _strip_audio_ext(book.get("title") or "")
                    chapter_title = (book.get("chapter_title") or "").strip()
                    author = (book.get("author") or book.get("narrator") or "").strip()
                    # title = chapter title so the widget shows which
                    # chapter is playing; artist = author; album = book.
                    title = chapter_title or _strip_audio_ext(title or "")
                    artist = author
                    album = book_title
                    cover = book.get("cover_art") or ""
                    if cover and cover != "not-found":
                        cover_path = cover
                else:
                    # Book not found in DB yet — fall back to the filename
                    # without its audio extension.
                    title = _strip_audio_ext(title or "")
            else:
                song = get_song_by_path(path)
                if song:
                    title = song.get("title") or title
                    artist = song.get("artist") or ""
                    album = song.get("album") or ""
                    cover = song.get("cover_art_path") or ""
                    if cover and cover != "not-found":
                        cover_path = cover
        except Exception:
            pass
        return title, artist, album, cover_path

    def _track_id_for(self, path: str) -> str:
        """Stable per-track object path. Per the MPRIS spec, trackid must
        be unique per track so clients can distinguish replays, and must
        NOT start with /org/mpris (those paths are reserved for MPRIS
        itself). We use our own /org/aria/... namespace."""
        if not path:
            return "/org/aria/track/none"
        h = hashlib.md5(path.encode("utf-8")).hexdigest()[:16]
        return f"/org/aria/track/{h}"

    def _build_metadata(self, path, title, artist, album, duration_ms,
                         cover_path=None, track_number=None, genre=None,
                         album_artist=None):
        url = "file://" + path if path else ""
        meta = {
            "mpris:trackid": ("o", self._track_id_for(path)),
            "mpris:length": ("x", int(duration_ms or 0) * USEC_PER_MSEC),
            "xesam:title": ("s", title or ""),
            "xesam:artist": ("as", [artist] if artist else []),
            "xesam:album": ("s", album or ""),
            "xesam:url": ("s", url),
        }
        if cover_path:
            if cover_path.startswith(("http://", "https://", "file://")):
                # Full URL (e.g. radio artwork from DuckDuckGo) — use as-is.
                meta["mpris:artUrl"] = ("s", cover_path)
            else:
                meta["mpris:artUrl"] = ("s", "file://" + cover_path)
        elif _PLACEHOLDER_COVER_URI and (path or title):
            # No cover for a real track/station — show Aria's CD placeholder
            # so desktop widgets display something instead of a blank.
            meta["mpris:artUrl"] = ("s", _PLACEHOLDER_COVER_URI)
        if track_number is not None:
            meta["xesam:trackNumber"] = ("i", int(track_number))
        if album_artist:
            meta["xesam:albumArtist"] = ("as", [album_artist])
        if genre:
            meta["xesam:genre"] = ("as", [genre])
        return meta

    def _wrap_variant(self, name, value, interface=MPRIS_PLAYER):
        sig = (_ROOT_SIG if interface == MPRIS_ROOT else _PLAYER_SIG).get(name, "s")
        return (sig, value)

    def _properties_changed(self, *names):
        changed = {}
        for name in names:
            val = self._get_property_value(name)
            if val is not None:
                changed[name] = self._wrap_variant(name, val)
        if changed and self._conn is not None:
            # CRITICAL: per the MPRIS spec, the PropertiesChanged signal is
            # defined on org.freedesktop.DBus.Properties — NOT on the MPRIS
            # Player interface. Clients (e.g. KDE's libkmpris PlayerContainer)
            # subscribe via a match rule on that interface; if we emit with
            # the wrong interface they never receive our state changes.
            class _Emitter:
                object_path = MPRIS_OBJECT
                interface = MPRIS_PROPS

            sig_msg = new_signal(_Emitter(), "PropertiesChanged", "sa{sv}as",
                                 (MPRIS_PLAYER, changed, []))
            self._send(sig_msg)

    def _get_property_value(self, name, interface=MPRIS_PLAYER):
        if interface == MPRIS_ROOT:
            # Identity: primary kind reports "Aria" (the canonical app
            # name); other kinds report "Aria — <Kind>" for disambiguation.
            if self._kind == "primary":
                identity = "Aria"
            else:
                identity = f"Aria — {_KIND_LABEL.get(self._kind, '')}"
            root_props = {
                "Identity": identity,
                "DesktopEntry": "aria",
                "SupportedUriSchemes": ["file"],
                "SupportedMimeTypes": [
                    "audio/mpeg", "audio/flac", "audio/ogg", "audio/wav",
                    "audio/aac", "audio/m4a", "audio/opus",
                ],
                "HasTrackList": False,
                "CanQuit": True,
                "CanRaise": True,
            }
            return root_props.get(name, "")

        if self._service is None:
            # Detached service — all Player properties report "nothing to do"
            return self._detached_player_value(name)

        # Volume from cached state (or direct read of service)
        vol = self._volume
        if self._service is not None:
            vol = float(getattr(self._service, "_volume", vol))

        is_playing = self._playback_status == "Playing"
        is_paused = self._playback_status == "Paused"
        can_pause = is_playing or is_paused
        can_seek = self._has_track and (is_playing or is_paused)
        can_control = True  # service is attached → controllable
        can_play = self._has_track

        # CanGoNext/CanGoPrevious: per the spec, if it is unknown whether a
        # Next/Previous call will succeed (we'd have to inspect the JS
        # queue), the property should be true. This also keeps the buttons
        # enabled even if the widget connected before a track loaded (KDE's
        # PlayerContainer only re-reads these via PropertiesChanged).
        # Radio and audiobooks have no tracklist — no next/prev, and
        # forwarding them would advance the music queue instead.
        can_go_next = self._supports_skip()
        can_go_previous = self._supports_skip()

        m = {
            "PlaybackStatus": self._playback_status,
            "Metadata": self._metadata,
            "Position": self._position_usec,
            "Volume": vol,
            "Rate": self._rate,
            "Shuffle": self._shuffle if self._supports_skip() else False,
            "MinimumRate": 0.1,
            "MaximumRate": 4.0,
            "CanGoNext": can_go_next,
            "CanGoPrevious": can_go_previous,
            "CanPlay": can_play,
            "CanPause": can_pause,
            "CanSeek": can_seek,
            "CanControl": can_control,
            "LoopStatus": self._loop_status(),
        }
        return m.get(name, "")

    def _detached_player_value(self, name: str):
        """Return the appropriate property value when no audio service is
        attached (e.g. before an audiobook/radio session is started)."""
        defaults = {
            "PlaybackStatus": "Stopped",
            "Metadata": {},
            "Position": 0,
            "Volume": 0.0,
            "Rate": 1.0,
            "Shuffle": False,
            "MinimumRate": 0.1,
            "MaximumRate": 4.0,
            "CanGoNext": False,
            "CanGoPrevious": False,
            "CanPlay": False,
            "CanPause": False,
            "CanSeek": False,
            "CanControl": False,  # nothing to control
            "LoopStatus": "None",
        }
        return defaults.get(name, "")

    def _loop_status(self) -> str:
        """Map the audio service's _repeat_mode to MPRIS LoopStatus."""
        if self._service is None:
            return "None"
        mode = getattr(self._service, "_repeat_mode", "off")
        # AudioService uses: off | line | word | song
        # AudiobookAudioService / RadioService don't have repeat.
        if mode == "song":
            return "Track"
        if mode == "playlist":
            return "Playlist"
        # line/word are Aria-specific repeat modes; map to None (MPRIS
        # doesn't have an equivalent — the loop is "off" from the spec's
        # perspective, even though Aria is repeating internally).
        return "None"

    # ── AudioService signal handlers (run on Qt main thread already) ──

    def _on_state_changed(self, *args, **kwargs):
        # Service may emit either "playing"/"paused"/etc., or RadioService
        # uses the same. Accept both state strings.
        state = args[0] if args else kwargs.get("state", "stopped")
        if state == "paused":
            new_status = "Paused"
        elif state == "playing":
            new_status = "Playing"
        elif state in ("stopped", "ended"):
            new_status = "Stopped"
        elif state == "loading":
            # "loading" maps to PlaybackStatus="Stopped" per the spec —
            # the track isn't yet playing, but the player is still
            # logically present. Don't emit a change.
            return
        else:
            return
        if new_status == self._playback_status:
            return
        self._playback_status = new_status
        self._properties_changed("PlaybackStatus", "CanPlay", "CanPause", "CanSeek")

    def _on_track_loaded(self, payload):
        path = ""
        title = ""
        artist = ""
        album = ""
        duration_ms = 0
        cover_path = None
        if isinstance(payload, dict):
            path = payload.get("path", "") or ""
            title = payload.get("title", "") or ""
            duration_ms = int(payload.get("duration_ms", 0) or 0)
            artist = payload.get("artist", "") or ""
            album = payload.get("album", "") or ""
            cover_path = payload.get("cover_art_path", "") or None
        else:
            # RadioService emits metadata_changed with a dict, but not via
            # track_loaded. If we get here from a non-dict, ignore.
            return
        if path and not (artist or album or cover_path):
            # Enrich from the music library or audiobook DB
            # (dispatches on the attached service type).
            title, artist, album, cover_path = self._lookup_track_metadata(
                path, title, duration_ms
            )
        if not title and path:
            title = _strip_audio_ext(path.split("/")[-1])
        # The library uses "not-found" as a sentinel for songs with no
        # cover art available. Treat it as no cover so we don't emit a
        # bogus `mpris:artUrl = "file://not-found"` to clients.
        if cover_path == "not-found":
            cover_path = None
        self._current_track_path = path
        self._has_track = bool(path) or bool(title)
        self._metadata = self._build_metadata(
            path, title, artist, album, duration_ms, cover_path
        )
        self._position_usec = 0
        # Include CanGoNext/CanGoPrevious so a widget that connected while
        # idle (no track) re-enables its next/prev buttons once a track loads.
        self._properties_changed(
            "Metadata", "CanPlay", "CanPause", "CanSeek", "Position",
            "CanGoNext", "CanGoPrevious",
        )

    def _on_position_changed(self, *args, **kwargs):
        # RadioService emits (pos_ms, behind_ms); others emit (pos_ms,).
        if args:
            pos_ms = args[0]
        else:
            pos_ms = kwargs.get("position_ms", 0)
        try:
            self._position_usec = int(pos_ms) * USEC_PER_MSEC
        except (TypeError, ValueError):
            pass

    def _on_radio_metadata_changed(self, meta):
        """RadioService emits metadata_changed with a dict of ICY metadata.
        We rebuild MPRIS Metadata from the current station + live song,
        including the cover the frontend found via DuckDuckGo."""
        if not isinstance(meta, dict):
            return
        if self._service is None:
            return
        station = meta.get("station_name", "") or ""
        song = meta.get("song", "") or ""
        artist = meta.get("artist", "") or ""
        cover = meta.get("cover_url", "") or ""
        if cover == "not-found":
            cover = ""
        # Title = live song (or station if no song), Album = station name.
        self._metadata = self._build_metadata(
            "", song or station, artist, station, 0, cover or None
        )
        self._has_track = bool(station or song)
        self._properties_changed("Metadata", "CanPlay", "CanPause", "CanSeek")

    def _on_repeat_mode_changed(self, mode):
        self._properties_changed("LoopStatus")

    def _on_volume_changed(self, volume):
        self._volume = float(volume)
        self._properties_changed("Volume")

    def _on_rate_changed(self, rate):
        self._rate = float(rate)
        self._properties_changed("Rate")

    def _on_seeked_signal(self, position_ms):
        """The audio service's seeked signal fires after any seek (whether
        initiated by the user, JS frontend, or MPRIS). Forward as the
        MPRIS Seeked signal so clients stay in sync."""
        try:
            self._position_usec = int(position_ms) * USEC_PER_MSEC

            class _Emitter:
                object_path = MPRIS_OBJECT
                interface = MPRIS_PLAYER

            sig_msg = new_signal(_Emitter(), "Seeked", "x", (self._position_usec,))
            self._send(sig_msg)
        except Exception as e:
            logger.debug("MPRIS:%s Seeked emit failed: %s", self._kind, e)
