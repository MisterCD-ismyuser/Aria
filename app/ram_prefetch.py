"""Warm the OS page cache for local audio files.

Aria reads each track from disk twice: once for mpv (audible playback) and
once for the visualizer, which streams the same file over the local HTTP
server. When something else is saturating the disk (e.g. a backup), mpv's
cache can underrun and the visualizer's stream can stall.

Draining a file into the page cache up front means both readers hit RAM
afterwards. The work is serialised on a single background thread so it never
adds parallel seek load, and it is bounded so large audiobooks are skipped
(callers only use this for music).
"""

from __future__ import annotations

import logging
import os
import queue
import threading
from collections import OrderedDict
from pathlib import Path

logger = logging.getLogger(__name__)

_CHUNK = 1024 * 1024
_DEFAULT_MAX_BYTES = 512 * 1024 * 1024
_RECENT_LIMIT = 32

_queue: "queue.Queue[tuple[str, int]]" = queue.Queue()
_lock = threading.Lock()
_inflight: set[str] = set()
_recent: "OrderedDict[str, None]" = OrderedDict()
_started = False


def _remember(path: str) -> None:
    """Record a warmed path. Caller must hold ``_lock``."""
    _recent[path] = None
    _recent.move_to_end(path)
    while len(_recent) > _RECENT_LIMIT:
        _recent.popitem(last=False)


def _warm(path: str) -> None:
    """Read ``path`` once so the kernel caches every block."""
    try:
        fd = os.open(path, os.O_RDONLY)
    except OSError as e:
        logger.debug("[prefetch] open failed %s: %s", path, e)
        return
    try:
        try:
            os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_WILLNEED)
        except (AttributeError, OSError):
            pass
        while os.read(fd, _CHUNK):
            pass
    except OSError as e:
        logger.debug("[prefetch] read failed %s: %s", path, e)
    finally:
        os.close(fd)


def _worker() -> None:
    while True:
        path, max_bytes = _queue.get()
        try:
            with _lock:
                already = path in _recent
            if already:
                continue
            try:
                ok = 0 < os.path.getsize(path) <= max_bytes
            except OSError:
                ok = False
            if not ok:
                continue
            _warm(path)
            with _lock:
                _remember(path)
            logger.info("[prefetch] warmed %s", path)
        except Exception as e:
            logger.debug("[prefetch] worker error: %s", e)
        finally:
            with _lock:
                _inflight.discard(path)
            _queue.task_done()


def _ensure_worker() -> None:
    global _started
    if _started:
        return
    with _lock:
        if _started:
            return
        threading.Thread(target=_worker, name="aria-prefetch", daemon=True).start()
        _started = True


def prefetch(file_path: str, max_bytes: int = _DEFAULT_MAX_BYTES) -> None:
    """Schedule ``file_path`` to be read into the page cache.

    No-op for empty/missing paths, already-warmed paths, or files larger than
    ``max_bytes``. Safe to call from the Qt main thread; the read happens on a
    background worker.
    """
    if not file_path:
        return
    path = str(Path(file_path).resolve())
    with _lock:
        if path in _recent or path in _inflight:
            return
        _inflight.add(path)
    _ensure_worker()
    _queue.put((path, max_bytes))
