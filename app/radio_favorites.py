"""Persistent internet-radio favorites (SQLite, user data)."""

from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager

from app.paths import DATA_DIR

DB_FILE = DATA_DIR / "radio_favorites.db"


@contextmanager
def _db():
    DB_FILE.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_FILE), timeout=5)
    try:
        conn.execute(
            """CREATE TABLE IF NOT EXISTS radio_favorites (
                   id TEXT PRIMARY KEY,
                   data TEXT NOT NULL,
                   sort_order INTEGER NOT NULL
               )"""
        )
        yield conn
    finally:
        conn.close()


def _key(station: dict) -> str:
    return str(
        station.get("stationuuid")
        or station.get("url")
        or station.get("url_resolved")
        or station.get("name")
        or ""
    )


def get_favorites() -> list[dict]:
    with _db() as conn:
        rows = conn.execute(
            "SELECT data FROM radio_favorites ORDER BY sort_order, rowid"
        ).fetchall()
    out: list[dict] = []
    for (data,) in rows:
        try:
            item = json.loads(data)
            if isinstance(item, dict):
                out.append(item)
        except Exception:
            continue
    return out


def save_favorites(favorites: list[dict]) -> bool:
    if not isinstance(favorites, list):
        return False
    with _db() as conn:
        conn.execute("DELETE FROM radio_favorites")
        for index, station in enumerate(favorites):
            if not isinstance(station, dict):
                continue
            key = _key(station)
            if not key:
                continue
            conn.execute(
                "INSERT OR REPLACE INTO radio_favorites (id, data, sort_order) VALUES (?, ?, ?)",
                (key, json.dumps(station, ensure_ascii=False), index),
            )
        conn.commit()
    return True


def migrate_from_config(raw) -> int:
    """Import the old config.json list once, then let the bridge drop the key."""
    if raw is None:
        return 0
    if isinstance(raw, str):
        try:
            raw = json.loads(raw or "[]")
        except Exception:
            return 0
    if not isinstance(raw, list):
        return 0
    # Don't overwrite a database that already has favorites.
    with _db() as conn:
        existing = conn.execute("SELECT COUNT(*) FROM radio_favorites").fetchone()[0]
    if existing:
        return 0
    save_favorites(raw)
    return len(raw)
