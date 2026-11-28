"""Single-instance and external-open forwarding for Aria.

The primary process owns a per-user QLocalServer. Later launches send their
open request over that socket and exit instead of creating a second window,
database writer, mpv instance, and MPRIS service.
"""

from __future__ import annotations

import json
import os

from PyQt6.QtCore import QLockFile, QObject, QThread, pyqtSignal
from PyQt6.QtNetwork import QLocalServer, QLocalSocket

from app.paths import STATE_DIR

_SERVER_NAME = f"aria-open-{os.getuid() if hasattr(os, 'getuid') else 'user'}"
_LOCK_FILE = STATE_DIR / "aria-instance.lock"


def _send(payload: dict, timeout_ms: int = 400) -> bool:
    sock = QLocalSocket()
    sock.connectToServer(_SERVER_NAME)
    if not sock.waitForConnected(timeout_ms):
        return False
    data = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
    sock.write(data)
    if not sock.waitForBytesWritten(timeout_ms):
        sock.disconnectFromServer()
        return False
    sock.disconnectFromServer()
    return True


def forward_open_files(paths: list[str]) -> bool:
    """Send already-open paths to the primary instance. Returns success."""
    return _send({"action": "open", "paths": paths})


def forward_activate() -> bool:
    """Ask the primary instance to raise its window."""
    return _send({"action": "activate"})


class SingleInstanceServer(QObject):
    open_requested = pyqtSignal(list)
    activate_requested = pyqtSignal()

    def __init__(self, parent: QObject | None = None):
        super().__init__(parent)
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        self._lock = QLockFile(str(_LOCK_FILE))
        self._lock.setStaleLockTime(5000)
        self._server = QLocalServer(self)
        try:
            self._server.setSocketOptions(QLocalServer.SocketOption.UserAccessOption)
        except Exception:
            pass
        self._server.newConnection.connect(self._accept_connections)
        self._socket_buffers: dict[QLocalSocket, bytearray] = {}

    def start(self) -> bool:
        """Become the primary instance or return False if one already exists."""
        if not self._lock.tryLock(100):
            return False
        # Safe: we hold the instance lock, so this socket is stale.
        QLocalServer.removeServer(_SERVER_NAME)
        if self._server.listen(_SERVER_NAME):
            return True
        self._lock.unlock()
        return False

    def stop(self) -> None:
        self._server.close()
        if self._lock.isLocked():
            self._lock.unlock()

    def _accept_connections(self) -> None:
        while self._server.hasPendingConnections():
            sock = self._server.nextPendingConnection()
            if sock is None:
                return
            self._socket_buffers[sock] = bytearray()
            sock.readyRead.connect(lambda s=sock: self._read_socket(s))
            sock.disconnected.connect(lambda s=sock: self._drop_socket(s))

    def _drop_socket(self, sock: QLocalSocket) -> None:
        self._socket_buffers.pop(sock, None)
        sock.deleteLater()

    def _read_socket(self, sock: QLocalSocket) -> None:
        buf = self._socket_buffers.get(sock)
        if buf is None:
            return
        buf.extend(bytes(sock.readAll()))
        while b"\n" in buf:
            raw, _, rest = bytes(buf).partition(b"\n")
            buf.clear()
            buf.extend(rest)
            self._handle_message(raw)

    def _handle_message(self, raw: bytes) -> None:
        if not raw.strip():
            return
        try:
            msg = json.loads(raw.decode("utf-8"))
        except Exception:
            return
        action = str(msg.get("action") or "")
        if action == "open":
            paths = [str(p) for p in (msg.get("paths") or []) if str(p or "")]
            if paths:
                self.open_requested.emit(paths)
            else:
                self.activate_requested.emit()
        elif action == "activate":
            self.activate_requested.emit()


def acquire_instance(paths: list[str]) -> SingleInstanceServer | None:
    """Try to become primary, otherwise forward to the running instance.

    Returns the server when this process is the primary. Returns None when the
    request was forwarded and the caller should exit. If startup races with a
    primary that has not begun listening yet, retry briefly.
    """
    server = SingleInstanceServer()
    for attempt in range(20):
        if server.start():
            return server
        if paths:
            if forward_open_files(paths):
                return None
        elif forward_activate():
            return None
        QThread.msleep(100)
    return server if server.start() else None
