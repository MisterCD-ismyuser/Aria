"""Per-track playback position persistence.

Used by AudioService for audiobook-mode position restore. Any track under the
configured audiobook_root will have its last position saved here, and resumed
on the next load_track().
"""

import logging
import os
import sqlite3
import time
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)

from app.paths import DB_FILE as _DB_FILE, DATA_DIR as _DB_DIR

_SCHEMA = """
CREATE TABLE IF NOT EXISTS playback_positions (
    file_path   TEXT PRIMARY KEY,
    position_ms INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL
);
"""


def _connect():
    _DB_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(_DB_FILE))
    conn.row_factory = sqlite3.Row
    return conn


def init_table():
    """Create the playback_positions table if it doesn't exist."""
    conn = _connect()
    try:
        conn.executescript(_SCHEMA)
        conn.commit()
    finally:
        conn.close()


def get(file_path: str) -> Optional[int]:
    """Return saved position in ms for file_path, or None if not set."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT position_ms FROM playback_positions WHERE file_path = ?",
            (file_path,),
        ).fetchone()
        return int(row["position_ms"]) if row else None
    finally:
        conn.close()


def set(file_path: str, position_ms: int) -> None:
    """Upsert position for file_path."""
    conn = _connect()
    try:
        conn.execute(
            """INSERT INTO playback_positions (file_path, position_ms, updated_at)
               VALUES (?, ?, ?)
               ON CONFLICT(file_path) DO UPDATE SET
                   position_ms = excluded.position_ms,
                   updated_at  = excluded.updated_at""",
            (file_path, int(position_ms), int(time.time())),
        )
        conn.commit()
    finally:
        conn.close()


def clear(file_path: str) -> None:
    """Delete saved position for file_path."""
    conn = _connect()
    try:
        conn.execute(
            "DELETE FROM playback_positions WHERE file_path = ?", (file_path,)
        )
        conn.commit()
    finally:
        conn.close()
