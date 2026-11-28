"""Per-chapter audiobook progress persistence.

Independent from the file-level playback_positions resume: this table records
how far into each individual chapter the user has listened, used to render
per-chapter progress bars and to drive per-chapter-aware resume (the furthest
chapter with any progress is the resume point, so re-listening an earlier
chapter never erases the user's forward position).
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
CREATE TABLE IF NOT EXISTS audiobook_chapter_progress (
    audiobook_id INTEGER NOT NULL,
    chapter_num  INTEGER NOT NULL,
    position_ms  INTEGER NOT NULL DEFAULT 0,
    completed    INTEGER NOT NULL DEFAULT 0,
    updated_at   INTEGER NOT NULL,
    PRIMARY KEY (audiobook_id, chapter_num),
    FOREIGN KEY (audiobook_id) REFERENCES audiobooks(id) ON DELETE CASCADE
);
"""


def _connect():
    _DB_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(_DB_FILE))
    conn.row_factory = sqlite3.Row
    return conn


def init_table():
    """Create the audiobook_chapter_progress table if it doesn't exist."""
    conn = _connect()
    try:
        conn.executescript(_SCHEMA)
        conn.commit()
    finally:
        conn.close()


def set_chapter_progress(
    audiobook_id: int, chapter_num: int, position_ms: int, completed: bool = False
) -> None:
    """Upsert progress for a single chapter. position_ms is chapter-relative."""
    conn = _connect()
    try:
        conn.execute(
            """INSERT INTO audiobook_chapter_progress
                   (audiobook_id, chapter_num, position_ms, completed, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(audiobook_id, chapter_num) DO UPDATE SET
                   position_ms = excluded.position_ms,
                   completed   = excluded.completed,
                   updated_at  = excluded.updated_at""",
            (int(audiobook_id), int(chapter_num), int(position_ms),
             1 if completed else 0, int(time.time())),
        )
        conn.commit()
    except Exception as e:
        logger.error("[AudiobookProgress] set failed: %s", e)
    finally:
        conn.close()


def get_book_progress(audiobook_id: int) -> dict:
    """Return {chapter_num: {'position_ms': int, 'completed': bool}} for a book."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT chapter_num, position_ms, completed FROM audiobook_chapter_progress WHERE audiobook_id = ?",
            (int(audiobook_id),),
        ).fetchall()
        return {
            int(r["chapter_num"]): {
                "position_ms": int(r["position_ms"]),
                "completed": bool(r["completed"]),
            }
            for r in rows
        }
    finally:
        conn.close()


def get_resume_point(audiobook_id: int) -> Optional[dict]:
    """Return the resume point: the furthest chapter (highest chapter_num)
    with any progress. Returns {'chapter_num': int, 'position_ms': int} or None."""
    conn = _connect()
    try:
        row = conn.execute(
            """SELECT chapter_num, position_ms FROM audiobook_chapter_progress
               WHERE audiobook_id = ?
               ORDER BY chapter_num DESC LIMIT 1""",
            (int(audiobook_id),),
        ).fetchone()
        if not row:
            return None
        return {"chapter_num": int(row["chapter_num"]), "position_ms": int(row["position_ms"])}
    finally:
        conn.close()
