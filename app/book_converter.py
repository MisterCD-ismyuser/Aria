"""Book Converter -- converts book files to HTML using ebook_convert.

Caches results in $XDG_CACHE_HOME/Aria/book_cache/{book_id}/{file_index}/book.html.
Cache is invalidated when the source file's mtime changes.
"""

import json
import logging
import os
import threading
import time
import traceback
from pathlib import Path
from typing import Optional

from app.ebook_convert import EbookConverter
from app.paths import BOOK_CACHE_DIR as CACHE_DIR

logger = logging.getLogger(__name__)

_conversion_queue: list[tuple[int, str, int, "threading.Event"]] = []
_conversion_lock = threading.Lock()
_active_workers = 0
_in_progress: set[tuple[int, int]] = set()
MAX_IMPORT_WORKERS = max(2, os.cpu_count() // 2)


def get_cache_path(book_id: int, file_index: int = 0) -> Path:
    cache = CACHE_DIR / str(book_id) / str(file_index)
    cache.mkdir(parents=True, exist_ok=True)
    return cache


def get_html_path(book_id: int, file_index: int = 0) -> Path:
    return get_cache_path(book_id, file_index) / "book.html"


def get_meta_path(book_id: int, file_index: int = 0) -> Path:
    return get_cache_path(book_id, file_index) / "meta.json"


def get_log_path(book_id: int, file_index: int = 0) -> Path:
    return get_cache_path(book_id, file_index) / "converter.log"


def _log(book_id: int, msg: str, file_index: int = 0) -> None:
    logger.warning("[BookConverter] %s", msg)
    try:
        log_path = get_log_path(book_id, file_index)
        with log_path.open("a") as f:
            f.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}\n")
    except Exception:
        pass


def is_cache_valid(book_id: int, source_path: str, file_index: int = 0) -> bool:
    html_path = get_html_path(book_id, file_index)
    meta_path = get_meta_path(book_id, file_index)
    if not html_path.exists() or not meta_path.exists():
        return False
    try:
        source_mtime = Path(source_path).stat().st_mtime
        meta = json.loads(meta_path.read_text())
        if meta.get("source_path") != source_path:
            return False
        if meta.get("source_mtime", 0) < source_mtime:
            return False
        return True
    except Exception:
        return False


def convert_to_html(source_path: str, book_id: int, file_index: int = 0) -> Optional[Path]:
    cache_dir = get_cache_path(book_id, file_index)
    html_path = get_html_path(book_id, file_index)
    meta_path = get_meta_path(book_id, file_index)
    try:
        source = Path(source_path)
        if not source.exists():
            _log(book_id, f"source file does not exist: {source_path}", file_index)
            return None

        # Clear old cache contents (preserve meta.json and converter.log)
        for item in cache_dir.iterdir():
            if item.name in ("meta.json", "converter.log"):
                continue
            if item.is_dir():
                import shutil
                shutil.rmtree(item, ignore_errors=True)
            else:
                item.unlink(missing_ok=True)

        # Convert using ebook_convert Python API.
        try:
            converter = EbookConverter(alpha_images=True)
            result = converter.convert_file(
                str(source),
                str(cache_dir / "book.html"),
            )
            _log(book_id, f"Converted successfully -> {html_path} "
                 f"({result.chapter_count} chapters, {result.total_chars} chars)", file_index)
        except Exception as e:
            _log(book_id, f"ebook_convert raised: {e!r}", file_index)
            return None

        if not html_path.exists():
            _log(book_id, f"ebook_convert completed but {html_path} was not created.", file_index)
            return None

        meta = {
            "source_path": source_path,
            "source_mtime": source.stat().st_mtime,
            "conversion_date": time.time(),
        }
        meta_path.write_text(json.dumps(meta, indent=2))
        return html_path
    except Exception:
        _log(book_id, f"Unexpected conversion error:\n{traceback.format_exc()}", file_index)
        return None


def start_background_conversion(book_id: int, source_path: str, priority: bool = False, file_index: int = 0) -> threading.Event:
    global _active_workers
    done_event = threading.Event()
    with _conversion_lock:
        if is_cache_valid(book_id, source_path, file_index):
            done_event.set()
            return done_event
        if any(q[0] == book_id and q[2] == file_index for q in _conversion_queue):
            done_event.set()
            return done_event
        if (book_id, file_index) in _in_progress:
            done_event.set()
            return done_event
        _conversion_queue.append((book_id, source_path, file_index, done_event))
        if priority or _active_workers < MAX_IMPORT_WORKERS:
            _active_workers += 1
            threading.Thread(target=_conversion_worker, daemon=True).start()
    return done_event


def _conversion_worker():
    global _active_workers
    while True:
        with _conversion_lock:
            if not _conversion_queue:
                _active_workers -= 1
                break
            book_id, source_path, file_index, done_event = _conversion_queue.pop(0)
            _in_progress.add((book_id, file_index))
        try:
            convert_to_html(source_path, book_id, file_index)
        except Exception:
            _log(book_id, f"Worker-level exception:\n{traceback.format_exc()}", file_index)
        finally:
            with _conversion_lock:
                _in_progress.discard((book_id, file_index))
            done_event.set()


def get_cached_html(book_id: int, file_index: int = 0) -> Optional[str]:
    html_path = get_html_path(book_id, file_index)
    if html_path.exists():
        return str(html_path)
    return None
