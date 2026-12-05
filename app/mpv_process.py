"""mpv subprocess + JSON IPC.

A long-lived mpv process is started once per app session. All commands are
sent over a Unix-domain socket using mpv's JSON IPC protocol. A dedicated
reader thread parses mpv's unsolicited events (time-pos, pause, file-loaded,
eof-reached, ...) and pushes them into a queue for the AudioService to drain.

Replaces the older MpvPlayer in app/player.py which conflated events and
request responses in a single line reader.
"""

import ctypes
import json
import logging
import os
import signal
import socket
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from queue import Empty, Queue
from typing import Any, Dict, Optional

from ._binaries import resolve_bin, clean_env

logger = logging.getLogger(__name__)


def _preexec_child():
    """Called in the child process just before mpv exec's.

    PR_SET_PDEATHSIG ensures the kernel delivers SIGTERM to mpv when the
    parent (Python) process dies — even if the parent was kill -9'd or
    suffered an unhandled exception/crash. setpgrp puts mpv in its own
    process group so we can kill the whole group on graceful shutdown.
    """
    os.setpgrp()
    try:
        import ctypes.util as _cutils
        _libc = _cutils.find_library("c")
        if _libc:
            _c = ctypes.CDLL(_libc, use_errno=True)
            _PR_SET_PDEATHSIG = 1
            _c.prctl(_PR_SET_PDEATHSIG, signal.SIGTERM)
    except Exception:
        pass


class MpvProcess:
    """Owns the mpv subprocess and its IPC socket.

    Threading model:
        - Main thread: issues commands via .command(). Thread-safe via _cmd_lock.
        - Reader thread (started by start()): reads JSON lines, dispatches:
              * responses (objects with request_id) -> _pending[request_id]
              * events (objects with "event" key)   -> _event_queue
    """

    def __init__(self, socket_path: Optional[str] = None):
        self._process: Optional[subprocess.Popen] = None
        self._socket_path = socket_path or os.path.join(
            tempfile.gettempdir(), "aria-mpv-socket"
        )
        self._sock: Optional[socket.socket] = None
        self._sock_lock = threading.Lock()
        self._cmd_lock = threading.Lock()

        self._next_request_id = 1
        self._pending: Dict[int, Dict[str, Any]] = {}
        self._pending_lock = threading.Lock()

        self._event_queue: "Queue[Dict[str, Any]]" = Queue()

        self._reader_thread: Optional[threading.Thread] = None
        self._stop_event = threading.Event()
        self._connected = False
        self._stderr_fh = None
        # Whether the 10-band EQ chain (biquads + limiter) is currently built
        # on this instance. Enables live per-band updates without rebuilding.
        self._eq_chain_built = False

    # ── Lifecycle ─────────────────────────────────────────────────────

    def start(self, extra_args: Optional[list[str]] = None) -> bool:
        """Start mpv and the reader thread. Returns True if connected.

        extra_args are inserted before the IPC-socket argument (used by the
        CD player for --cdda-device and related options)."""

        if self._process and self._process.poll() is None:
            return self._connected

        if os.path.exists(self._socket_path):
            try:
                os.unlink(self._socket_path)
            except OSError:
                pass

        try:
            mpv_bin = resolve_bin("mpv", "MPV_BIN")
            # Capture mpv's stderr to a per-instance log so startup hangs
            # (e.g. audio init) are diagnosable. One file per socket name.
            self._stderr_fh = None
            try:
                from app.paths import STATE_DIR
                log_path = STATE_DIR / f"mpv-{Path(self._socket_path).name}.log"
                log_path.parent.mkdir(parents=True, exist_ok=True)
                self._stderr_fh = open(log_path, "ab")
            except Exception:
                self._stderr_fh = None
            args = [
                mpv_bin,
                "--no-video",
                "--no-terminal",
                "--idle=yes",
                "--force-window=no",
                # Buffer local audio into RAM so playback survives brief disk
                # stalls (e.g. while a backup hammers the same drive). Bounded
                # per instance; --cache-on-disk=no keeps it purely in memory.
                "--cache=yes",
                "--cache-pause=yes",
                "--cache-on-disk=no",
                "--demuxer-max-bytes=128MiB",
                "--demuxer-max-back-bytes=32MiB",
                "--demuxer-readahead-secs=30",
            ]
            if extra_args:
                args.extend(extra_args)
            args.append(f"--input-ipc-server={self._socket_path}")
            self._process = subprocess.Popen(
                args,
                stdout=subprocess.DEVNULL,
                stderr=self._stderr_fh if self._stderr_fh else subprocess.DEVNULL,
                # PR_SET_PDEATHSIG: kernel sends SIGTERM to mpv if the
                # parent (Python process) dies — even on SIGKILL / crash.
                # Also put mpv in its own process group so we can kill
                # the whole group on graceful shutdown.
                preexec_fn=_preexec_child,
                # Strip LD_LIBRARY_PATH: the frozen app sets it to its bundled
                # _internal dir, whose libstdc++ may be older than what host
                # libraries (e.g. libjack) need on other machines. Without it,
                # mpv uses its own RUNPATH + the host's system libs, so the
                # bundled mpv works on any host regardless of build machine.
                env=clean_env(),
            )
        except FileNotFoundError:
            logger.error("[mpv] binary not found (bundled or on PATH)")
            return False

        for _ in range(60):
            if self._stop_event.is_set():
                return False
            if os.path.exists(self._socket_path):
                if self._connect():
                    break
            time.sleep(0.05)
        else:
            logger.error("[mpv] timed out waiting for IPC socket")
            return False

        self._stop_event.clear()
        self._reader_thread = threading.Thread(
            target=self._reader_loop, name="mpv-reader", daemon=True
        )
        self._reader_thread.start()
        logger.info("[mpv] started, IPC at %s", self._socket_path)
        return True

    def shutdown(self) -> None:
        """Stop mpv and the reader thread.

        Tries the graceful IPC quit first, then escalates to SIGTERM on
        the whole process group, and finally SIGKILL if mpv resists.
        """
        self._stop_event.set()
        # 1. Graceful quit via IPC
        if self._sock:
            try:
                with self._sock_lock:
                    self._sock.sendall(b'{"command":["quit"]}\n')
            except OSError:
                pass
        if self._process and self._process.poll() is None:
            try:
                self._process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                # 2. SIGTERM the process group
                try:
                    os.killpg(self._process.pid, signal.SIGTERM)
                    self._process.wait(timeout=1)
                except (subprocess.TimeoutExpired, ProcessLookupError):
                    # 3. Final resort
                    try:
                        os.killpg(self._process.pid, signal.SIGKILL)
                        self._process.wait(timeout=0.5)
                    except (subprocess.TimeoutExpired, ProcessLookupError):
                        pass
        self._process = None
        self._close_sock()
        if self._stderr_fh:
            try:
                self._stderr_fh.close()
            except Exception:
                pass
            self._stderr_fh = None

    def _connect(self) -> bool:
        try:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.connect(self._socket_path)
            s.settimeout(0.05)
            with self._sock_lock:
                self._sock = s
            self._connected = True
            return True
        except OSError as e:
            logger.debug("[mpv] connect failed: %s", e)
            self._connected = False
            return False

    def _close_sock(self) -> None:
        with self._sock_lock:
            if self._sock:
                try:
                    self._sock.close()
                except OSError:
                    pass
                self._sock = None
        self._connected = False

    # ── Reader thread ─────────────────────────────────────────────────

    def _reader_loop(self) -> None:
        """Read JSON lines from mpv and dispatch responses vs events."""
        buf = b""
        while not self._stop_event.is_set():
            sock = self._sock
            if not sock:
                time.sleep(0.05)
                continue
            try:
                chunk = sock.recv(4096)
            except socket.timeout:
                continue
            except OSError:
                # Connection dropped — try to reconnect once
                logger.warning("[mpv] socket error, reconnecting")
                self._close_sock()
                time.sleep(0.2)
                if not self._connect():
                    time.sleep(0.5)
                continue
            if not chunk:
                logger.info("[mpv] socket closed by peer")
                self._close_sock()
                time.sleep(0.2)
                if not self._connect():
                    time.sleep(0.5)
                continue

            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except json.JSONDecodeError:
                    logger.warning("[mpv] unparseable line: %r", line[:200])
                    continue
                if "request_id" in msg:
                    with self._pending_lock:
                        self._pending[msg["request_id"]] = msg
                elif "event" in msg:
                    self._event_queue.put(msg)
                else:
                    # Unrecognized — log at debug
                    logger.debug("[mpv] unhandled msg: %s", msg)

    # ── Commands ──────────────────────────────────────────────────────

    def command(self, *args: Any, wait: bool = True, timeout: float = 2.0) -> Optional[Dict[str, Any]]:
        """Send a command to mpv. If wait=True, return the response dict.

        Examples:
            command("get_property", "duration")
            command("set_property", "pause", True)
            command("loadfile", "/path/to/file.mp3", "replace")
        """
        with self._cmd_lock:
            if not self._connected and not self._connect():
                return None
            sock = self._sock
            if not sock:
                return None

            with self._pending_lock:
                req_id = self._next_request_id
                self._next_request_id += 1
                # Prune stale responses: wait=False commands never consume
                # theirs, and timed-out wait=True responses linger. Without
                # this, rapid fire-and-forget commands (e.g. volume changes)
                # grow _pending unboundedly.
                if len(self._pending) > 256:
                    cutoff = req_id - 1024
                    for k in [k for k in self._pending if k < cutoff]:
                        del self._pending[k]

            payload = {"command": list(args), "request_id": req_id}
            try:
                data = (json.dumps(payload) + "\n").encode()
                with self._sock_lock:
                    sock.sendall(data)
            except OSError as e:
                logger.error("[mpv] send failed: %s", e)
                self._close_sock()
                return None

            if not wait:
                return None

            deadline = time.time() + timeout
            while time.time() < deadline:
                with self._pending_lock:
                    if req_id in self._pending:
                        return self._pending.pop(req_id)
                time.sleep(0.02)
            logger.warning("[mpv] command timed out: %r", args)
            return None

    # ── Event draining ────────────────────────────────────────────────

    def drain_events(self) -> list:
        """Return and clear all queued events. Non-blocking."""
        out = []
        while True:
            try:
                out.append(self._event_queue.get_nowait())
            except Empty:
                break
        return out

    # ── Convenience (used by AudioService) ────────────────────────────

    def get_property(self, name: str, default: Any = None) -> Any:
        resp = self.command("get_property", name)
        if resp and resp.get("error") == "success":
            return resp.get("data", default)
        return default

    def set_property(self, name: str, value: Any, wait: bool = True) -> bool:
        resp = self.command("set_property", name, value, wait=wait)
        return bool(resp and resp.get("error") == "success")

    def observe_property(self, name: str, id_: Optional[int] = None) -> None:
        """Subscribe to property change events."""
        if id_ is None:
            id_ = abs(hash(name)) % (10**6)
        self.command("observe_property", id_, name)

    def loadfile(self, path: str, mode: str = "replace") -> bool:
        return bool(self.command("loadfile", path, mode))

    def seek(self, seconds: float, style: str = "absolute") -> bool:
        """Seek to `seconds`. style: 'absolute', 'relative', 'relative-percent'."""
        return bool(self.command("seek", seconds, style))

    # ── Equalizer ─────────────────────────────────────────────────────

    # Standard 10-band graphic EQ frequencies
    EQ_FREQUENCIES = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
    # Q factor used to derive each band's width (Hz) for anequalizer.
    EQ_Q = 1.4
    # anequalizer applies per channel, so each band gets c0 + c1 entries.
    EQ_CHANNELS = 2
    EQ_ANEQ_LABEL = "@aneq"   # label used by `af add`/`af remove`
    EQ_ANEQ_CMD = "aneq"      # label used by `af-command` (no @ prefix)
    EQ_ANEQ_TARGET = "anequalizer"

    @classmethod
    def _eq_width_hz(cls, band: int) -> float:
        return cls.EQ_FREQUENCIES[band] / cls.EQ_Q

    @classmethod
    def _anequalizer_graph(cls, gains: list[float]) -> str:
        """FFmpeg anequalizer graph with 10 bands x 2 channels baked in.
        Entry index for (band, channel) is band * EQ_CHANNELS + channel.
        Gains are in dB; the params option uses a |-separated band list."""
        entries = []
        for i, freq in enumerate(cls.EQ_FREQUENCIES):
            g = float(gains[i]) if i < len(gains) else 0.0
            w = cls._eq_width_hz(i)
            for ch in range(cls.EQ_CHANNELS):
                entries.append(f"c{ch} f={freq} w={w:.0f} g={g}")
        params = "|".join(entries)
        return f"anequalizer=params='{params}'"

    @classmethod
    def _limiter_spec(cls) -> str:
        # Transparent peak limiter: fast attack with lookahead catches EQ
        # overshoot transients; level=off keeps it a pure peak limiter (no
        # auto-gain/pumping), so the signal passes untouched below 0.95.
        # NOTE: the lavfi graph must be wrapped in [ ... ] or mpv splits on
        # the colons and the filter silently fails to load.
        return ("[alimiter=level_in=1:level_out=1:limit=0.95:attack=0.5:"
                "release=150:level=off:latency=on]")

    def update_eq_gain(self, band: int, gain: float) -> bool:
        """Update a single EQ band's gain live via anequalizer's `change`
        command (af-command -> avfilter_graph_send_command). No chain rebuild,
        so there is no audio glitch while dragging. Sends one command per
        channel entry (c0, c1)."""
        if band < 0 or band >= len(self.EQ_FREQUENCIES):
            return False
        freq = self.EQ_FREQUENCIES[band]
        w = int(self._eq_width_hz(band))
        for ch in range(self.EQ_CHANNELS):
            idx = band * self.EQ_CHANNELS + ch
            self.command(
                "af-command", self.EQ_ANEQ_CMD, "change",
                f"{idx}|f={freq}|w={w}|g={gain}",
                self.EQ_ANEQ_TARGET, wait=False,
            )
        return True

    def apply_eq_chain(self, gains: list[float]) -> bool:
        """Build the full EQ chain: one anequalizer (10 bands x 2 channels)
        plus a peak limiter. Added once; live gain changes use update_eq_gain
        instead of rebuilding."""
        graph = self._anequalizer_graph(gains)
        self.command("af", "add", f"{self.EQ_ANEQ_LABEL}:lavfi=[{graph}]", wait=False)
        self.command("af", "add", "@limiter:lavfi=" + self._limiter_spec(), wait=False)
        self._eq_chain_built = True
        return True

    def apply_eq_chain_sync(self, gains: list[float]) -> bool:
        """Synchronous build for the pre-playback path — blocks until the
        chain is ready on the target mpv instance."""
        graph = self._anequalizer_graph(gains)
        self.command("af", "add", f"{self.EQ_ANEQ_LABEL}:lavfi=[{graph}]")
        self.command("af", "add", "@limiter:lavfi=" + self._limiter_spec())
        self._eq_chain_built = True
        return True

    def remove_eq_chain(self) -> bool:
        """Remove the anequalizer and limiter filters."""
        self.command("af", "remove", self.EQ_ANEQ_LABEL, wait=False)
        self.command("af", "remove", "@limiter", wait=False)
        self._eq_chain_built = False
        return True

    def remove_eq_chain_sync(self) -> bool:
        self.command("af", "remove", self.EQ_ANEQ_LABEL)
        self.command("af", "remove", "@limiter")
        self._eq_chain_built = False
        return True

    def reapply_eq(self, gains: list[float]) -> bool:
        """Apply a set of gains. Builds the chain once, then live-updates each
        band — repeated calls (slider drags) never rebuild the chain, so there
        are no clicks or stutter during adjustment."""
        if not gains:
            return self.disable_eq()
        if not self._eq_chain_built:
            self.apply_eq_chain(gains)
        else:
            for i, g in enumerate(gains):
                self.update_eq_gain(i, g)
        return True

    def disable_eq(self) -> bool:
        """Remove the EQ chain — clean signal path."""
        if self._eq_chain_built:
            self.remove_eq_chain()
        return True

    def disable_eq_sync(self) -> bool:
        """Synchronous removal for the pre-playback path."""
        if self._eq_chain_built:
            self.remove_eq_chain_sync()
        return True
