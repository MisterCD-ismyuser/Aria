"""Per-book reader state (book files + reading positions) in library.db."""

from __future__ import annotations

import json
import re
import sqlite3
import time
from contextlib import contextmanager

from app.paths import DB_FILE, DATA_DIR

_POS_RE = re.compile(r"^audiobook_bookpos_(auto1|auto2|bookmark)_(\d+)_(\d+)$")
_FILES_RE = re.compile(r"^audiobook_book_files_(\d+)$")
_DETECTED_RE = re.compile(r"^audiobook_book_files_detected_(\d+)$")
_PATH_RE = re.compile(r"^audiobook_book_path_(\d+)$")


@contextmanager
def _db():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_FILE), timeout=5)
    try:
        conn.execute(
            """CREATE TABLE IF NOT EXISTS audiobook_reader_state (
                   book_id INTEGER PRIMARY KEY,
                   files TEXT NOT NULL DEFAULT '[]',
                   files_detected INTEGER NOT NULL DEFAULT 0,
                   current_path TEXT NOT NULL DEFAULT '',
                   positions TEXT NOT NULL DEFAULT '{}',
                   updated_at TEXT NOT NULL
               )"""
        )
        yield conn
    finally:
        conn.close()


def _default() -> dict:
    return {"files": [], "files_detected": False, "current_path": "", "positions": {}}


def get_state(book_id: int) -> dict:
    with _db() as conn:
        row = conn.execute(
            "SELECT files, files_detected, current_path, positions FROM audiobook_reader_state WHERE book_id = ?",
            (int(book_id),),
        ).fetchone()
    if not row:
        return _default()
    try:
        files = json.loads(row[0])
    except Exception:
        files = []
    try:
        positions = json.loads(row[3])
    except Exception:
        positions = {}
    return {
        "files": files if isinstance(files, list) else [],
        "files_detected": bool(row[1]),
        "current_path": str(row[2] or ""),
        "positions": positions if isinstance(positions, dict) else {},
    }


def save_state(book_id: int, state: dict) -> bool:
    if not isinstance(state, dict):
        return False
    files = state.get("files") if isinstance(state.get("files"), list) else []
    positions = state.get("positions") if isinstance(state.get("positions"), dict) else {}
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    with _db() as conn:
        conn.execute(
            """INSERT INTO audiobook_reader_state
               (book_id, files, files_detected, current_path, positions, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(book_id) DO UPDATE SET
                   files = excluded.files,
                   files_detected = excluded.files_detected,
                   current_path = excluded.current_path,
                   positions = excluded.positions,
                   updated_at = excluded.updated_at""",
            (
                int(book_id),
                json.dumps(files, ensure_ascii=False),
                1 if state.get("files_detected") else 0,
                str(state.get("current_path") or ""),
                json.dumps(positions, ensure_ascii=False),
                now,
            ),
        )
        conn.commit()
    return True


def migrate_from_config(config_cache: dict) -> int:
    """Import legacy per-book config keys once. Returns number of books."""
    grouped: dict[int, dict] = {}

    def book_state(book_id: int) -> dict:
        return grouped.setdefault(book_id, _default())

    for key, value in list(config_cache.items()):
        match = _POS_RE.match(key)
        if match:
            slot, book, file_index = match.group(1), int(match.group(2)), match.group(3)
            st = book_state(book)
            positions = st["positions"].setdefault(file_index, {})
            if isinstance(value, dict):
                positions[slot] = value
            continue
        match = _FILES_RE.match(key)
        if match:
            book_state(int(match.group(1)))["files"] = value if isinstance(value, list) else []
            continue
        match = _DETECTED_RE.match(key)
        if match:
            book_state(int(match.group(1)))["files_detected"] = bool(value)
            continue
        match = _PATH_RE.match(key)
        if match:
            book_state(int(match.group(1)))["current_path"] = str(value or "")

    if not grouped:
        return 0
    # Don't overwrite rows created by a newer build.
    with _db() as conn:
        existing = {
            int(r[0]) for r in conn.execute("SELECT book_id FROM audiobook_reader_state").fetchall()
        }
    count = 0
    for book_id, state in grouped.items():
        if book_id in existing:
            continue
        save_state(book_id, state)
        count += 1
    return count


def legacy_keys(config_cache: dict) -> list[str]:
    """Keys that were imported and can now be removed from config.json."""
    return [
        key for key in list(config_cache.keys())
        if _POS_RE.match(key) or _FILES_RE.match(key)
        or _DETECTED_RE.match(key) or _PATH_RE.match(key)
    ]
