"""Local metadata overrides for audio CDs, keyed by Disc ID + audio fingerprint."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import subprocess
import threading
import time
from pathlib import Path

from app._binaries import clean_env, resolve_bin
from app.paths import CACHE_DIR, DATA_DIR

DB_FILE = DATA_DIR / "cd_overrides.db"
_LEGACY_JSON = CACHE_DIR / "cd_metadata_overrides.json"
_INIT_LOCK = threading.Lock()
_DB_READY = False


def _connect() -> sqlite3.Connection:
    _ensure_db()
    conn = sqlite3.connect(str(DB_FILE), timeout=5)
    conn.execute("PRAGMA busy_timeout=5000")
    return conn


from contextlib import contextmanager


@contextmanager
def _db():
    conn = _connect()
    try:
        yield conn
    finally:
        conn.close()


def _ensure_db() -> None:
    global _DB_READY
    if _DB_READY:
        return
    with _INIT_LOCK:
        if _DB_READY:
            return
        DB_FILE.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(DB_FILE), timeout=5)
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute(
                """CREATE TABLE IF NOT EXISTS cd_overrides (
                       disc_id TEXT NOT NULL,
                       fingerprint TEXT NOT NULL DEFAULT '',
                       metadata TEXT NOT NULL,
                       created TEXT NOT NULL,
                       updated TEXT NOT NULL,
                       PRIMARY KEY (disc_id, fingerprint)
                   )"""
            )
            conn.commit()
            _migrate_legacy_json(conn)
        finally:
            conn.close()
        _DB_READY = True


def _migrate_legacy_json(conn: sqlite3.Connection) -> None:
    if not _LEGACY_JSON.exists():
        return
    try:
        data = json.loads(_LEGACY_JSON.read_text(encoding="utf-8"))
        discs = data.get("discs") if isinstance(data, dict) else {}
        if isinstance(discs, dict):
            for disc_id, entries in discs.items():
                for entry in entries or []:
                    if not isinstance(entry, dict):
                        continue
                    metadata = entry.get("metadata")
                    if not isinstance(metadata, dict):
                        continue
                    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                    conn.execute(
                        """INSERT OR REPLACE INTO cd_overrides
                           (disc_id, fingerprint, metadata, created, updated)
                           VALUES (?, ?, ?, ?, ?)""",
                        (
                            str(disc_id),
                            str(entry.get("fingerprint") or ""),
                            json.dumps(metadata, ensure_ascii=False),
                            str(entry.get("created") or now),
                            str(entry.get("updated") or now),
                        ),
                    )
            conn.commit()
        # Keep the old file as a recoverable backup rather than deleting it.
        try:
            _LEGACY_JSON.replace(_LEGACY_JSON.with_suffix(".json.migrated"))
        except OSError:
            pass
        print(f"[CD] migrated metadata overrides into {DB_FILE}")
    except Exception as exc:
        print(f"[CD] override JSON migration failed: {exc}")


def needs_fingerprint(disc_id: str) -> bool:
    """True only when a Disc ID has more than one cached override."""
    if not disc_id:
        return False
    with _db() as conn:
        row = conn.execute(
            "SELECT COUNT(*) FROM cd_overrides WHERE disc_id = ?", (disc_id,)
        ).fetchone()
    return bool(row and row[0] > 1)


def _metadata_from_row(row) -> dict | None:
    if not row:
        return None
    try:
        data = json.loads(row[0])
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def get_override(disc_id: str, fingerprint: str = "") -> dict | None:
    if not disc_id:
        return None
    with _db() as conn:
        if fingerprint:
            row = conn.execute(
                "SELECT metadata FROM cd_overrides WHERE disc_id = ? AND fingerprint = ?",
                (disc_id, fingerprint),
            ).fetchone()
            if row:
                return _metadata_from_row(row)
        rows = conn.execute(
            "SELECT metadata FROM cd_overrides WHERE disc_id = ?",
            (disc_id,),
        ).fetchall()
    if not fingerprint and len(rows) == 1:
        return _metadata_from_row(rows[0])
    return None


def save_override(disc_id: str, fingerprint: str, metadata: dict) -> bool:
    if not disc_id or not isinstance(metadata, dict):
        return False
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    with _db() as conn:
        conn.execute(
            """INSERT INTO cd_overrides
               (disc_id, fingerprint, metadata, created, updated)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(disc_id, fingerprint) DO UPDATE SET
                   metadata = excluded.metadata,
                   updated = excluded.updated""",
            (
                disc_id,
                fingerprint or "",
                json.dumps(metadata, ensure_ascii=False),
                now,
                now,
            ),
        )
        conn.commit()
    return True


def apply_override(result: dict | None, override: dict | None) -> dict:
    """User edits win over detected/MusicBrainz metadata."""
    out = dict(result or {})
    if not isinstance(override, dict):
        return out
    for key in ("album", "artist", "album_artist", "year", "genre"):
        value = override.get(key)
        if isinstance(value, str) and value.strip():
            out[key] = value.strip()
    tracks = out.get("tracks") if isinstance(out.get("tracks"), dict) else {}
    for number, info in (override.get("tracks") or {}).items():
        if not isinstance(info, dict):
            continue
        current = tracks.get(number) if isinstance(tracks.get(number), dict) else {}
        tracks[number] = {
            "title": str(info.get("title") or current.get("title") or ""),
            "artist": str(info.get("artist") or current.get("artist") or ""),
            "duration_ms": int(current.get("duration_ms") or info.get("duration_ms") or 0),
        }
    if tracks:
        out["tracks"] = tracks
    out["ok"] = True
    out["found"] = True
    out["source"] = "user"
    return out


def forget_override(disc_id: str, fingerprint: str = "") -> bool:
    if not disc_id:
        return False
    with _db() as conn:
        if fingerprint:
            conn.execute(
                "DELETE FROM cd_overrides WHERE disc_id = ? AND fingerprint = ?",
                (disc_id, fingerprint),
            )
        else:
            conn.execute("DELETE FROM cd_overrides WHERE disc_id = ?", (disc_id,))
        conn.commit()
    return True


def _start_seconds(track: dict) -> float:
    try:
        return max(0.0, float(track.get("start_lba") or 0) / 75.0)
    except (TypeError, ValueError):
        return 0.0


def audio_fingerprint(device: str, tracks: list[dict]) -> str:
    """Hash short PCM samples from several tracks.

    This distinguishes different albums that happen to share a TOC, while the
    same album in another drive/copy produces the same fingerprint.
    """
    if not device or not tracks:
        return ""
    ffmpeg = resolve_bin("ffmpeg")
    h = hashlib.sha256()
    if len(tracks) <= 5:
        indices = list(range(len(tracks)))
    else:
        indices = sorted({0, 1, len(tracks) // 4, len(tracks) // 2,
                          3 * len(tracks) // 4, len(tracks) - 2, len(tracks) - 1})
    got_any = False
    for index in indices:
        track = tracks[index]
        try:
            number = int(track.get("number") or index + 1)
        except (TypeError, ValueError):
            number = index + 1
        cmd = [
            ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error",
            "-f", "libcdio", "-paranoia_mode", "verify",
            "-ss", f"{_start_seconds(track):.3f}", "-t", "4",
            "-i", device, "-map", "0:a:0", "-vn",
            "-f", "s16le", "-ac", "2", "-ar", "44100", "-",
        ]
        try:
            proc = subprocess.Popen(
                cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                env=clean_env(),
            )
            out, _ = proc.communicate(timeout=30)
            if proc.returncode != 0 or not out:
                continue
            h.update(number.to_bytes(2, "little"))
            h.update(len(out).to_bytes(8, "little"))
            h.update(out)
            got_any = True
        except Exception:
            continue
    return h.hexdigest() if got_any else ""
