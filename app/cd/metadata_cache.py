"""Fast cache of successfully resolved CD metadata, keyed by Disc ID/TOC."""

from __future__ import annotations

import json
import os
import sqlite3
import time
from contextlib import contextmanager

from app.paths import CACHE_DIR

DB_FILE = CACHE_DIR / "cd_metadata_cache.db"


@contextmanager
def _db():
    DB_FILE.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_FILE), timeout=5)
    try:
        conn.execute(
            """CREATE TABLE IF NOT EXISTS cd_metadata_cache (
                   disc_id TEXT PRIMARY KEY,
                   metadata TEXT NOT NULL,
                   updated INTEGER NOT NULL
               )"""
        )
        yield conn
    finally:
        conn.close()


def get_cached(disc_id: str) -> dict | None:
    if not disc_id:
        return None
    with _db() as conn:
        row = conn.execute(
            "SELECT metadata, updated FROM cd_metadata_cache WHERE disc_id = ?",
            (disc_id,),
        ).fetchone()
    if not row:
        return None
    try:
        data = json.loads(row[0])
        return data if isinstance(data, dict) and data.get("found") else None
    except Exception:
        return None


def save_cached(disc_id: str, metadata: dict) -> bool:
    if not disc_id or not isinstance(metadata, dict) or not metadata.get("found"):
        return False
    with _db() as conn:
        conn.execute(
            """INSERT INTO cd_metadata_cache (disc_id, metadata, updated)
               VALUES (?, ?, ?)
               ON CONFLICT(disc_id) DO UPDATE SET
                   metadata = excluded.metadata,
                   updated = excluded.updated""",
            (disc_id, json.dumps(metadata, ensure_ascii=False), int(time.time())),
        )
        conn.commit()
    return True


def forget_cached(disc_id: str) -> bool:
    if not disc_id:
        return False
    with _db() as conn:
        conn.execute("DELETE FROM cd_metadata_cache WHERE disc_id = ?", (disc_id,))
        conn.commit()
    return True
