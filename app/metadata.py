"""Metadata enhancement — MusicBrainz lookup, cover art download.

An EnhancementWorker (QThread) picks pending songs from a SQLite queue
table, infers missing artist/album from folder names, queries MusicBrainz
at 1 req/sec, downloads cover art, and updates the library database.

Folder-context inference example:
  /music/Atreyu/2006 Death Grip/01 - Ex's.flac
  → artist="Atreyu", album="2006 Death Grip", track=1
"""

import json
import logging
import os
import re
import socket
import sqlite3
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional

from app._binaries import resolve_bin
from app import USER_AGENT

FFMPEG = resolve_bin("ffmpeg", "FFMPEG_BIN")
FFPROBE = resolve_bin("ffprobe", "FFPROBE_BIN")

from PyQt6.QtCore import QThread, pyqtSignal

# ── Global socket timeout ──────────────────────────────────────────
# urllib.request.urlopen(timeout=N) only covers the read phase.
# On Linux the TCP connect() syscall may hang indefinitely without a
# socket-level timeout. Setting this globally ensures every HTTP
# request in this module has a 30-second hard deadline at the OS
# level, covering both the connect phase and the read phase.
#
# Also: every request adds "Connection: close" to prevent stale
# socket reuse across songs — the worker makes many back-to-back
# requests and a previous response that wasn't fully consumed can
# leave a socket in CLOSE_WAIT, causing the next request to hang.
socket.setdefaulttimeout(30)


# ── SSRF guard for cover-art fetches ──────────────────────────────
# Cover URLs can originate from the webview renderer (untrusted). Only
# http(s) to public hosts is allowed — no file:// schemes, no localhost,
# no private/loopback/link-local IP ranges.
_PRIVATE_IP_BLOCKS = (
    '10.', '127.', '169.254.', '172.16.', '172.17.', '172.18.', '172.19.',
    '172.20.', '172.21.', '172.22.', '172.23.', '172.24.', '172.25.',
    '172.26.', '172.27.', '172.28.', '172.29.', '172.30.', '172.31.',
    '192.168.', '0.',
)


def _is_safe_cover_url(url: str) -> bool:
    try:
        u = urllib.parse.urlparse(url)
    except Exception:
        return False
    if u.scheme not in ('http', 'https'):
        return False
    host = (u.hostname or '').lower()
    if not host:
        return False
    if host == 'localhost' or host.endswith('.localhost') or host == 'localhost.localdomain':
        return False
    if host == '0.0.0.0' or host.startswith('::') or host.startswith('['):
        return False
    if host.count('.') == 3 and all(c.isdigit() or c == '.' for c in host):
        if host.startswith(_PRIVATE_IP_BLOCKS):
            return False
    return True

logger = logging.getLogger(__name__)

from app.paths import (
    DATA_DIR as _DATA_DIR,
    DB_FILE as _DB_FILE,
    MB_CACHE_FILE as _MB_CACHE_FILE,
    COVERS_DIR as _COVERS_DIR_DEFAULT,
    PENDING_COVERS_DIR as _PENDING_DIR,
    ARTIST_BIO_CACHE_FILE as _ARTIST_BIO_CACHE_FILE,
    ARTIST_IMG_DIR as _ARTIST_IMG_DIR,
    repair_artist_image_path as _repair_artist_image_path,
    is_valid_image_bytes as _is_valid_image_bytes,
    is_valid_image_file as _is_valid_image_file,
    CONFIG_FILE as _CONFIG_FILE,
)

_MB_URL = "https://musicbrainz.org/ws/2/release/"
_CA_URL = "https://coverartarchive.org/release/{mbid}/front"

# MusicBrainz rate limit: 1 request per second
_MB_RATE_LIMIT = 1.05

# Per-source rate limits (seconds between requests). Each source has its
# own published threshold and is throttled independently.
#
# MusicBrainz: 1 request per second per their API rules.
# Cover Art Archive: no published limit; no throttle.
_RATE_LIMIT_MB = 1.05

# Reactive backoff: when a source returns 429 (rate limited) or 503
# (service unavailable), sleep this long and retry.
_BACKOFF_SECONDS = 10.0

# Maximum retries per call (1 initial + 2 retries = 3 total).
_MAX_RETRIES = 3

# After this many consecutive 429/503 hits on the same source, mark
# the source as unavailable for the rest of the run. The counter
# resets on any successful response.
_UNAVAILABLE_THRESHOLD = 5

# Per-source runtime state. Resets on process restart. Each entry:
#   last:            float — timestamp of the last request sent
#   unavailable:     bool   — True if the source has been rate-limited
#                              into submission for this run
#   consecutive_429: int    — running tally of 429/503 responses;
#                              resets to 0 on any success
_source_state = {
    "mb":     {"last": 0.0, "unavailable": False, "consecutive_429": 0},
}

_ENHANCEMENT_QUEUE_SCHEMA = """
CREATE TABLE IF NOT EXISTS enhancement_queue (
    song_id         INTEGER PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE,
    status          TEXT NOT NULL DEFAULT 'pending',
    detect_features INTEGER NOT NULL DEFAULT 0,
    fetch_artist_images INTEGER NOT NULL DEFAULT 0,
    updated_at      REAL,
    missing_fields  TEXT NOT NULL DEFAULT '',
    attempt_count   INTEGER NOT NULL DEFAULT 0,
    purpose         TEXT NOT NULL DEFAULT 'metadata',
    scope           TEXT NOT NULL DEFAULT 'full'
);
"""

_ENHANCEMENT_MIGRATIONS = [
    "ALTER TABLE enhancement_queue ADD COLUMN detect_features INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE enhancement_queue ADD COLUMN missing_fields TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE enhancement_queue ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE enhancement_queue ADD COLUMN purpose TEXT NOT NULL DEFAULT 'metadata'",
    "ALTER TABLE enhancement_queue ADD COLUMN scope TEXT NOT NULL DEFAULT 'full'",
]

# Per-song attempt cap. After this many passes the worker stops re-trying
# and marks the row skipped, preventing runaway loops on misbehaving sources.
_MAX_ATTEMPTS = 3


# ── Queue helpers (piggyback on the library DB connection) ──────────

def init_enhancement_queue():
    _DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(_DB_FILE))
    conn.execute("PRAGMA journal_mode=WAL")
    try:
        conn.executescript(_ENHANCEMENT_QUEUE_SCHEMA)
        for mig in _ENHANCEMENT_MIGRATIONS:
            try:
                conn.execute(mig)
            except sqlite3.OperationalError:
                pass  # column already exists
        # Reset any orphaned 'processing' rows from a previous crash
        conn.execute("UPDATE enhancement_queue SET status = 'pending' WHERE status = 'processing'")
        conn.commit()
    finally:
        conn.close()


def init_genre_queue():
    """Reset orphaned genre enrichment 'processing' rows on startup."""
    conn = _connect()
    try:
        conn.execute(
            "UPDATE enhancement_queue SET status = 'pending' "
            "WHERE status = 'processing' AND purpose = 'genre'"
        )
        conn.commit()
    finally:
        conn.close()


def _connect():
    conn = sqlite3.connect(str(_DB_FILE))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    return conn


def add_to_queue(song_id: int, detect_features: bool = False,
                 missing_fields: str = "", fetch_artist_images: bool = False,
                 purpose: str = "metadata", scope: str = "full"):
    """Insert a song into the enhancement queue. If a row already exists, the
    missing_fields list, detect_features, and fetch_artist_images flags are refreshed;
    the status is reset to 'pending' and the attempt counter is cleared so the worker will
    process it again.

    scope: 'fast' (album-level lookups only; per-song fallback only for songs
    with no album) or 'full' (album-level + per-song fallback)."""
    conn = _connect()
    try:
        existing = conn.execute(
            "SELECT song_id, status FROM enhancement_queue WHERE song_id = ?",
            (song_id,),
        ).fetchone()
        if existing:
            # If previously done/skipped, reset; if pending/processing, leave
            # status alone (the worker owns those) but refresh the field list.
            new_status = "pending" if existing["status"] in ("done", "skipped") else existing["status"]
            conn.execute(
                """UPDATE enhancement_queue
                   SET missing_fields = ?,
                       detect_features = ?,
                       fetch_artist_images = ?,
                       status = ?,
                       attempt_count = 0,
                       purpose = ?,
                       scope = ?
                   WHERE song_id = ?""",
                (missing_fields, int(detect_features), int(fetch_artist_images), new_status, purpose, scope, song_id),
            )
        else:
            conn.execute(
                """INSERT INTO enhancement_queue
                   (song_id, status, detect_features, fetch_artist_images, missing_fields, attempt_count, purpose, scope)
                   VALUES (?, 'pending', ?, ?, ?, 0, ?, ?)""",
                (song_id, int(detect_features), int(fetch_artist_images), missing_fields, purpose, scope),
            )
        conn.commit()
    finally:
        conn.close()


def increment_attempt(song_id: int) -> int:
    """Atomically increment attempt_count and return the new value."""
    conn = _connect()
    try:
        conn.execute(
            "UPDATE enhancement_queue SET attempt_count = attempt_count + 1, updated_at = ? WHERE song_id = ?",
            (time.time(), song_id),
        )
        conn.commit()
        row = conn.execute(
            "SELECT attempt_count FROM enhancement_queue WHERE song_id = ?",
            (song_id,),
        ).fetchone()
        return int(row["attempt_count"]) if row else 0
    finally:
        conn.close()


def next_pending() -> Optional[Dict[str, Any]]:
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT q.song_id, q.detect_features, q.fetch_artist_images, q.missing_fields, q.attempt_count, "
            "       s.file_path, s.artist, s.album, s.title, s.mbid "
            "FROM enhancement_queue q JOIN songs s ON q.song_id = s.id "
            "WHERE q.status = 'pending' "
            "ORDER BY s.artist, s.album "
            "LIMIT 1"
        ).fetchone()
        return dict(row) if row else None
    finally:
        conn.close()


def _get_all_pending_songs() -> list[Dict[str, Any]]:
    """Return all pending songs from the enhancement queue, ordered by artist/album."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT q.song_id, q.detect_features, q.fetch_artist_images, q.missing_fields, q.attempt_count, q.scope, "
            "       s.file_path, s.artist, s.album, s.title, s.mbid, s.file_name "
            "FROM enhancement_queue q JOIN songs s ON q.song_id = s.id "
            "WHERE q.status = 'pending' "
            "ORDER BY s.artist, s.album"
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


def get_pending_by_purpose(purpose: str) -> list[Dict[str, Any]]:
    """Return all pending songs for a specific purpose (e.g., 'genre'), ordered by artist/album."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT q.song_id, q.detect_features, q.fetch_artist_images, q.missing_fields, q.attempt_count, "
            "       s.file_path, s.artist, s.album, s.title, s.mbid, s.file_name "
            "FROM enhancement_queue q JOIN songs s ON q.song_id = s.id "
            "WHERE q.status = 'pending' AND q.purpose = ? "
            "ORDER BY s.artist, s.album",
            (purpose,),
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


def mark_processing(song_id: int):
    conn = _connect()
    try:
        conn.execute(
            "UPDATE enhancement_queue SET status='processing', updated_at=? WHERE song_id=?",
            (time.time(), song_id),
        )
        conn.commit()
    finally:
        conn.close()


def mark_done(song_id: int):
    conn = _connect()
    try:
        conn.execute(
            "UPDATE enhancement_queue SET status='done', updated_at=? WHERE song_id=?",
            (time.time(), song_id),
        )
        conn.commit()
    finally:
        conn.close()


def mark_skipped(song_id: int):
    conn = _connect()
    try:
        conn.execute(
            "UPDATE enhancement_queue SET status='skipped', updated_at=? WHERE song_id=?",
            (time.time(), song_id),
        )
        conn.commit()
    finally:
        conn.close()


def queue_pending_count() -> int:
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT count(*) as c FROM enhancement_queue WHERE status='pending'"
        ).fetchone()
        return row["c"] if row else 0
    finally:
        conn.close()


def queue_total_count() -> int:
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT count(*) as c FROM enhancement_queue WHERE status IN ('pending', 'processing')"
        ).fetchone()
        return row["c"] if row else 0
    finally:
        conn.close()


def update_song_in_db(song_id: int, meta: Dict[str, Any]):
    """Write enhancement results to the songs row.

    Behavior is conservative:
      - For each text field (artist, album, title, key_signature, cover_art_path),
        if the row has `*_inferred=1` (meaning the value was guessed from
        folder structure at import time) AND the new value is non-empty AND
        different from the current value, the new value is written.
      - Otherwise the existing value is preserved (the COALESCE path).
      - `genre` and `other_tags` are MERGED (union of tokens) with the
        existing values, not overwritten. The "add all" behavior — every
        source contributes its tags and the union is what gets stored.
      - mbid is always overwritten if a new non-empty one is provided.
      - The *inferred flag is cleared once the field has been confirmed
        by an external lookup, so a future re-scan won't re-overwrite
        it if the value is identical to the cleaned one.
    """
    conn = _connect()
    try:
        row = conn.execute("SELECT * FROM songs WHERE id = ?", (song_id,)).fetchone()
        if not row:
            return
        db = dict(row)

        def _resolved(field: str, new_value, *, string: bool):
            """Decide what to write for `field`. Returns (write_value, clear_flag).
            write_value=None means 'preserve existing'.
            string=True means use the COALESCE(NULLIF(?,''), ...) pattern."""
            if not new_value:
                return (None, False)
            flag_col = f"{field}_inferred"
            inferred = int(db.get(flag_col) or 0) == 1
            current = db.get(field) or ""
            if string:
                new_str = str(new_value).strip()
                if not new_str:
                    return (None, False)
                if inferred and current.strip() != new_str:
                    return (new_str, True)
                return (None, False)  # preserve current
            # Numeric: overwrite if inferred and value differs (incl. zero→nonzero)
            try:
                if inferred and (current or 0) != (new_value or 0):
                    return (new_value, True)
            except Exception:
                pass
            return (None, False)

        # Resolve each field
        new_artist,   clr_artist   = _resolved("artist",   meta.get("artist"),   string=True)
        new_album,    clr_album    = _resolved("album",    meta.get("album"),    string=True)
        new_title,    clr_title    = _resolved("title",    meta.get("title"),    string=True)
        new_track,    clr_track    = _resolved("track_num", meta.get("track_num"), string=False)
        # BPM/key come from audio analysis (never folder inference) — always
        # write the measured value when present. The old _resolved() path
        # silently dropped them because there is no bpm_inferred/key_inferred flag.
        new_bpm = meta.get("bpm") or None
        new_key = (meta.get("key_signature") or "").strip() or None
        clr_bpm = False
        clr_key = False
        new_year,     clr_year     = _resolved("year",     meta.get("year"),     string=False)
        new_cover,    clr_cover    = _resolved("cover_art_path", meta.get("cover_art_path"), string=True)
        new_mbid                   = meta.get("mbid", "") or ""

        # Genre and other_tags: MERGE with existing values rather than overwrite.
        # This is the "add all" behavior — every source contributes its tags,
        # and the union is what gets stored. No inferred-flag protection
        # here: genre comes from authoritative sources (file tags + lookups),
        # not from folder-structure inference, so it's always safe to merge.
        def _merged_field(field: str, new_value) -> str:
            if not new_value:
                return ""
            return _join_token_set(
                _parse_token_set(db.get(field)),
                _parse_token_set(new_value),
            )

        new_genre     = _merged_field("genre",      meta.get("genre"))
        new_other_tags = _merged_field("other_tags", meta.get("other_tags"))

        cover_write = new_cover if new_cover is not None else ""
        if cover_write:
            print(f"[aria-player] UPDATE_DB: cover_art_path='{cover_write}' (inferred={int(db.get('cover_art_path_inferred') or 0)}) for id={song_id}", flush=True)

        conn.execute(
            """UPDATE songs SET
               artist=COALESCE(NULLIF(?,''), artist),
               album=COALESCE(NULLIF(?,''), album),
               title=COALESCE(NULLIF(?,''), title),
               track_num=COALESCE(?, track_num),
               bpm=COALESCE(?, bpm),
                key_signature=COALESCE(?, key_signature),
                genre=COALESCE(NULLIF(?,''), genre),
                other_tags=COALESCE(NULLIF(?,''), other_tags),
                year=COALESCE(?, year),
                cover_art_path=COALESCE(NULLIF(?,''), cover_art_path),
                mbid=COALESCE(NULLIF(?,''), mbid),
                metadata_absent = 0
                WHERE id=?""",
            (
                new_artist if new_artist is not None else "",
                new_album if new_album is not None else "",
                new_title if new_title is not None else "",
                new_track,
                new_bpm,
                new_key if new_key is not None else "",
                new_genre,
                new_other_tags,
                new_year,
                new_cover if new_cover is not None else "",
                new_mbid,
                song_id,
            ),
        )

        # Clear inferred flags where we successfully overwrote.
        clears = []
        if clr_artist:  clears.append("artist_inferred = 0")
        if clr_album:   clears.append("album_inferred = 0")
        if clr_title:   clears.append("title_inferred = 0")
        if clr_track:   clears.append("track_num_inferred = 0")  # column may not exist; ignored via COALESCE in try
        if clears:
            try:
                conn.execute(
                    f"UPDATE songs SET {', '.join(clears)} WHERE id = ?",
                    (song_id,),
                )
            except sqlite3.OperationalError:
                # Older DBs may not have track_num_inferred — ignore.
                pass

        conn.commit()
        # Mirror the MBID into the album-level cache so cover-only scans
        # for sibling songs on the same album can skip the search.
        if new_mbid:
            # Use whichever artist/album we ended up writing (or the
            # current DB values when we preserved).
            eff_artist = new_artist if new_artist is not None else (db.get("artist") or "")
            eff_album  = new_album  if new_album  is not None else (db.get("album")  or "")
            if eff_artist and eff_album:
                from app.library import set_album_mbid
                set_album_mbid(eff_artist, eff_album, new_mbid)
    finally:
        conn.close()


def has_enhanceable_metadata(artist: str, album: str) -> bool:
    """Return True if there's enough context to attempt a MusicBrainz lookup."""
    return bool(artist and album and artist.strip() and album.strip())


def _metadata_incomplete(result: dict) -> bool:
    """Return True if any metadata field is still empty/missing."""
    if not result.get("artist", "").strip():
        return True
    if not result.get("album", "").strip():
        return True
    if not result.get("year"):
        return True
    if not result.get("genre", ""):
        return True
    if not result.get("cover_art_path", ""):
        return True
    return False


# ── Folder context inference ────────────────────────────────────────

_TRACK_RE = re.compile(r"^(\d{1,3})\s*[-.)]\s*")


def infer_context(file_path: str, existing_artist: str, existing_album: str, existing_title: str) -> Dict[str, Any]:
    """Guess missing metadata from the directory structure.

    Target layout:
        .../ArtistName/AlbumName/01 - SongTitle.ext

    Falls back gracefully when any part is missing.

    Returns a dict with the standard fields plus an extra "inferred" set
    naming the fields that were filled from folder structure (not from
    file tags). Callers that don't care about provenance can ignore the
    set. Fields that came from existing_artist / existing_album / etc.
    (i.e., file tags) are NOT in the set.
    """
    p = Path(file_path)
    artist = existing_artist.strip() if existing_artist else ""
    album = existing_album.strip() if existing_album else ""
    title = existing_title.strip() if existing_title else ""
    track_num = None
    inferred: set = set()

    # If we already have artist and album, no need to infer
    if artist and album:
        return {"artist": artist, "album": album, "title": title,
                "track_num": track_num, "inferred": inferred}

    # Guard: if the filename has a track prefix AND all tags are empty,
    # this file almost certainly has embedded metadata that ffprobe
    # couldn't read. Don't overwrite with folder names.
    stem = p.stem
    if _TRACK_RE.match(stem) and not artist and not album and not title:
        return {"artist": artist, "album": album, "title": title,
                "track_num": track_num, "inferred": inferred}

    # Try folder names
    parent = p.parent
    grandparent = parent.parent if parent != p.root else None

    if not artist and grandparent and grandparent.name:
        artist = grandparent.name
        inferred.add("artist")
    if not album and parent.name:
        album = parent.name
        inferred.add("album")

    # Try track number from filename
    stem = p.stem
    m = _TRACK_RE.match(stem)
    if m:
        try:
            track_num = int(m.group(1))
        except ValueError:
            pass
        if not title:
            title = _TRACK_RE.sub("", stem).strip()
            if title and title != existing_title.strip():
                inferred.add("title")

    return {
        "artist": artist.strip(),
        "album": album.strip(),
        "title": title.strip() or stem,
        "track_num": track_num,
        "inferred": inferred,
    }


# ── MusicBrainz + Cover Art cache ───────────────────────────────────

def _load_mb_cache() -> dict:
    if _MB_CACHE_FILE.exists():
        try:
            return json.loads(_MB_CACHE_FILE.read_text(encoding="utf-8"))
        except Exception:
            return {}
    return {}


def _save_mb_cache(cache: dict):
    try:
        _MB_CACHE_FILE.write_text(json.dumps(cache), encoding="utf-8")
    except Exception as e:
        logger.warning("[Metadata] Failed to save MusicBrainz cache: %s", e)


def _cache_key(artist: str, album: str) -> str:
    return f"{artist.lower().strip()}|{album.lower().strip()}"


def _wait_for_source(name: str, threshold: float) -> None:
    """Block until `threshold` seconds have passed since the last call to
    this source. Updates `_source_state[name]["last"]` to now.

    If the source is marked unavailable (too many consecutive rate-limit
    hits), returns immediately. Callers should still attempt the
    request — this helper only handles the *wait*, not the *skip* logic.
    Use `_source_state[name]["unavailable"]` to check availability
    before sending the request.
    """
    if _source_state[name]["unavailable"]:
        return
    now = time.time()
    last = _source_state[name]["last"]
    if last and (now - last) < threshold:
        time.sleep(threshold - (now - last))
    _source_state[name]["last"] = time.time()


def _mark_result(name: str, success: bool) -> None:
    """Update the per-source state after a request.

    On success: reset the consecutive-429 counter and clear the
    unavailable flag. The source is back to normal.

    On failure (429/503): bump the counter. If it hits
    _UNAVAILABLE_THRESHOLD, mark the source unavailable for the rest
    of the run.
    """
    if success:
        _source_state[name]["consecutive_429"] = 0
        _source_state[name]["unavailable"] = False
        return
    _source_state[name]["consecutive_429"] += 1
    if _source_state[name]["consecutive_429"] >= _UNAVAILABLE_THRESHOLD:
        _source_state[name]["unavailable"] = True
        logger.warning(
            "[Metadata] %s marked unavailable after %d consecutive rate-limit hits",
            name, _source_state[name]["consecutive_429"],
        )


def _is_source_unavailable(name: str) -> bool:
    """True if the source has been rate-limited into submission."""
    return _source_state[name]["unavailable"]


# ── MusicBrainz lookup ──────────────────────────────────────────────

def _lookup_musicbrainz(artist: str, album: str) -> Optional[Dict[str, Any]]:
    cache = _load_mb_cache()
    ck = _cache_key(artist, album)
    if ck in cache:
        cached = cache[ck]
        # Older builds cached misses as None. Those stale negatives blocked
        # later successful lookups (e.g. an album added to MusicBrainz after
        # the first query); treat them as a miss and refetch.
        if cached is not None:
            return cached

    if _is_source_unavailable("mb"):
        return None

    data = None
    for attempt in range(_MAX_RETRIES):
        _wait_for_source("mb", _RATE_LIMIT_MB)
        logger.info("[Metadata] MB lookup: %s - %s", artist, album)
        try:
            import urllib.parse as _uparse
            query = f'artist:"{artist}" AND release:"{album}"'
            url = f"{_MB_URL}?query={_uparse.quote(query)}&fmt=json&limit=3"
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Connection": "close"})
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read().decode())
            _mark_result("mb", True)
            break
        except urllib.error.HTTPError as e:
            if e.code in (429, 503):
                _mark_result("mb", False)
                if attempt < _MAX_RETRIES - 1:
                    logger.warning(
                        "[Metadata] MB rate-limited (HTTP %d), attempt %d/%d, waiting %ds",
                        e.code, attempt + 1, _MAX_RETRIES, int(_BACKOFF_SECONDS),
                    )
                    time.sleep(_BACKOFF_SECONDS)
                    continue
                logger.warning(
                    "[Metadata] MB rate-limited after %d attempts, giving up",
                    _MAX_RETRIES,
                )
                return None
            # Non-rate-limit HTTP error: log once, give up.
            logger.warning("[Metadata] MB query failed: HTTP %d %s", e.code, e.reason)
            return None
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            # Transient network error: try again unless this was the last attempt.
            if attempt < _MAX_RETRIES - 1:
                logger.warning(
                    "[Metadata] MB network error (%s), attempt %d/%d, waiting %ds",
                    type(e).__name__, attempt + 1, _MAX_RETRIES, int(_BACKOFF_SECONDS),
                )
                time.sleep(_BACKOFF_SECONDS)
                continue
            logger.warning("[Metadata] MB network error after %d attempts: %s", _MAX_RETRIES, e)
            return None
        except Exception as e:
            logger.warning("[Metadata] MB query failed: %s", e)
            return None

    if data is None:
        return None

    releases = data.get("releases", [])
    if not releases:
        # Don't persist negative results: they can become stale and would
        # permanently hide otherwise valid MusicBrainz metadata.
        return None

    best = releases[0]
    for r in releases:
        if r.get("score", 0) > 80:
            best = r; break

    mbid = best.get("id")
    year = best.get("date", "")[:4] if best.get("date") else ""
    ac = best.get("artist-credit")
    artist_name = ac[0].get("name", artist) if ac else artist
    artist_mbid = ac[0].get("artist", {}).get("id") if ac else None
    result = {
        "source": "musicbrainz",
        "mbid": mbid,
        "title": best.get("title", album),
        "artist": artist_name,
        "year": year,
        "genres": "",
        "tags": "",
        "cover_url": None,
    }
    if mbid:
        result["cover_url"] = _CA_URL.format(mbid=mbid)
    if artist_mbid and artist_name:
        try:
            from app.library import store_artist_mbid as _sam
            _sam(artist_name, artist_mbid)
            fetch_artist_data(artist_name, artist_mbid)
        except Exception:
            pass

    # Try release-group genres + tags. Routed to separate fields so
    # genres go to `songs.genre` and tags go to `songs.other_tags`.
    rg = best.get("release-group", {})
    if rg:
        rg_data = _mb_release_group_genres(rg["id"])
        if rg_data.get("genres"):
            result["genres"] = rg_data["genres"]
        if rg_data.get("tags"):
            result["tags"] = rg_data["tags"]

    _save_mb_cache(cache)
    return result


# ── Token-set helpers (used for genre and other_tags merging) ───────

def _parse_token_set(s) -> set:
    """Parse a comma/semicolon/slash-separated string into a lowercased
    set of trimmed tokens. Empty/None → empty set.

    Used for the `genre` and `other_tags` columns, which are both stored
    as comma-separated strings. The parser is intentionally permissive
    because source APIs (e.g. MusicBrainz) can use different
    separators and casings.
    """
    if not s:
        return set()
    s = str(s).replace(";", ",").replace("/", ",")
    return {p.strip().lower() for p in s.split(",") if p.strip()}


def _join_token_set(*sets) -> str:
    """Union a list of token sets and return a stable, sorted,
    comma-separated string. Empty union → empty string.

    Stability (alphabetical sort) is important so the stored value
    doesn't churn between scans when the same set is rebuilt.
    """
    merged = set()
    for s in sets:
        if s:
            merged |= s
    return ", ".join(sorted(merged))


# Backward-compatible aliases for the original genre-specific names.
_parse_genres = _parse_token_set
_join_genres = _join_token_set


# ── Album-name cleaner (lookup-time only, conservative) ────────────
# Many users have folder structures like
#   /music/Camellia/Nacreous Snowmelt (THX 70k Twitter Followers)/...
#   /music/Live/2008.06.30 - The Black Parade Is Dead!/...
# whose directory names get copied wholesale into songs.album by the
# import path. Before sending these to MusicBrainz
# album-search, we strip the obvious noise. Storage is never modified
# — cleaning happens at lookup time only.
#
# Conservative: only clear patterns that are unambiguously trailing
# metadata. Anything genuinely ambiguous is left alone.

_LOOKUP_STRIP_PATTERNS = [
    # Date (YYYY.MM.DD / YYYY-MM-DD) — accepts an optional leading
    # separator so it also strips dates at the start of the string
    # (e.g. "2008.06.30 - The Black Parade Is Dead!").
    (re.compile(r"(?:^|\s*-\s*)\d{4}[.\-]\d{2}[.\-]\d{2}"), ""),
    # 4-digit year — also accepts an optional leading separator for
    # leading-year cases (e.g. "2002 - Suicide Notes...").
    (re.compile(r"(?:^|\s*-\s*)\d{4}(?=\s*[-–—\s]|$)"), ""),
    # " - Disc N" / "(Disc N)" / "[Disc N]" trailing
    (re.compile(r"\s*[\-\(\[]\s*[Dd]isc\s*\d+\s*[\)\]]?\s*$"), ""),
    # " (FLAC)" / " [FLAC]" / " - FLAC" trailing
    (re.compile(r"\s*[\-\(\[]\s*FLAC\s*[\)\]]?\s*$", re.IGNORECASE), ""),
    # " (THX 70k Twitter Followers)" / "(THX 70K Followers)" trailing
    (re.compile(r"\s*\(\s*THX\s+\d+[kK]?\s+(?:[Tt]witter\s+)?[Ff]ollowers?\s*\)\s*$", re.IGNORECASE), ""),
    # " (Thanks for 90k Twitter Followers)"
    (re.compile(r"\s*\(\s*[Tt]hanks\s+for\s+\d+[kK]?\s+[Ff]ollowers?\s*\)\s*$"), ""),
    # " - 2020 Halloween+++++++++ VIP" (year + word + + + VIP)
    (re.compile(r"\s*-\s*\d{4}\s+\w[\w\s]*\+*\s*VIP\s*$", re.IGNORECASE), ""),
    # " - Original wav files" / " - Original wav file"
    (re.compile(r"\s*-\s*[Oo]riginal\s+[Ww]av\s+[Ff]iles?\s*$"), ""),
    # " - Original Soundcloud Files" / " - Soundcloud & Youtube Releases"
    (re.compile(r"\s*-\s*(?:[Oo]riginal\s+)?(?:[Ss]ound[Cc]loud|[Yy]ou[Tt]ube)\s*(?:&|and)\s*(?:[Yy]ou[Tt]ube|[Ss]ound[Cc]loud)\s+[Rr]eleases?\s*$"), ""),
    # " - Original Soundcloud Files" alone (no & Youtube part)
    (re.compile(r"\s*-\s*[Oo]riginal\s+[Ss]ound[Cc]loud\s+[Ff]iles?\s*$"), ""),
]

# Strip a leftover leading " - " / " -" / " — " after noise has been
# removed. Catches cases like "2008.06.30 - X" → " - X" → "X".
_LEADING_DASH_RE = re.compile(r"^\s*[-–—]\s*")

# Album names that are generic / unidentifiable. When the cleaned album
# name matches any of these, the worker skips album-level search and
# falls back directly to title+artist freetext on MusicBrainz.
_GENERIC_ALBUM_NAMES = frozenset({
    "", "single", "ep", "unknown", "various", "unknown album",
    "digital single", "online release", "unknown release",
    "original soundcloud files", "original wav files", "original wav file",
})

_SOUNDTRACK_PATTERNS = frozenset({
    "soundtrack", "original soundtrack", "ost", "original motion picture soundtrack",
    "motion picture soundtrack", "film score", "score", "original score",
    "original tv score", "television soundtrack", "tv soundtrack",
    "game soundtrack", "video game soundtrack",
})


def _is_soundtrack_album(album_name: str) -> bool:
    """Return True if the album name indicates a soundtrack.

    Soundtrack albums often have diverse track genres that don't match
    the album-level genres from MusicBrainz. Per-track lookups give
    more accurate results for these albums.
    """
    lower = album_name.lower().strip()
    if not lower:
        return False
    # Exact match against known patterns
    if lower in _SOUNDTRACK_PATTERNS:
        return True
    # Substring containment for broader matching
    if "soundtrack" in lower or "original score" in lower:
        return True
    # Ends with common soundtrack suffixes
    if lower.endswith(" ost") or lower.endswith(" (ost)"):
        return True
    return False


def _clean_album_for_lookup(artist: str, album: str) -> tuple:
    """Return (cleaned_artist, cleaned_album) for external lookups.

    Strips leading / trailing noise patterns from the album string. If
    the album starts with the artist name followed by ' - ' (case-
    insensitive match), the leading portion is dropped. Storage is
    never modified.

    Conservative by design: ambiguous cases are left alone rather than
    being guessed. Patterns are applied iteratively (capped at 3
    passes) so a leading date → leftover separator → "Artist - Album"
    chain all get resolved.
    """
    cleaned_album = (album or "").strip()
    cleaned_artist = (artist or "").strip()
    if not cleaned_album:
        return cleaned_artist, cleaned_album

    # Apply noise-strip patterns iteratively until stable.
    for _ in range(3):
        prev = cleaned_album
        for pat, repl in _LOOKUP_STRIP_PATTERNS:
            new = pat.sub(repl, cleaned_album).strip()
            if new and new != cleaned_album:
                cleaned_album = new
        # Strip a leftover leading separator after noise removal.
        cleaned_album = _LEADING_DASH_RE.sub("", cleaned_album).strip()
        if cleaned_album == prev:
            break

    # "Artist - Album" detection (exact case-insensitive prefix match).
    if cleaned_artist and " - " in cleaned_album:
        prefix = f"{cleaned_artist} - "
        if cleaned_album.lower().startswith(prefix.lower()):
            rest = cleaned_album[len(prefix):].strip()
            if rest:
                cleaned_album = rest

    return cleaned_artist, cleaned_album


def _artist_match_loose(a: str, b: str) -> bool:
    """Loose artist-name match for free-text search filtering.

    Returns True if either string contains the other (case-insensitive),
    or if they share most tokens. Used to avoid pulling in a song by
    the wrong artist when the album-search fallback runs.
    """
    a_n = (a or "").strip().lower()
    b_n = (b or "").strip().lower()
    if not a_n or not b_n:
        return False
    if a_n == b_n:
        return True
    if a_n in b_n or b_n in a_n:
        return True
    # Token overlap: at least 50% of the smaller string's tokens
    a_tokens = set(a_n.split())
    b_tokens = set(b_n.split())
    if not a_tokens or not b_tokens:
        return False
    overlap = a_tokens & b_tokens
    smaller = min(len(a_tokens), len(b_tokens))
    return bool(overlap) and (len(overlap) / smaller) >= 0.5


# ── Targeted lookups (called by enhance_song_targeted) ──────────────
# These variants short-circuit when the caller has no need for the data a
# source would return. They return None on a no-op so the caller can
# cleanly iterate through them.

def _mb_search_release(artist: str, album: str) -> Optional[Dict[str, Any]]:
    """MusicBrainz release search → returns dict with at least {mbid, year,
    artist, title, cover_url, genres} or None on failure / no result."""
    result = _lookup_musicbrainz(artist, album)
    if not result:
        return None
    return result


def _mb_release_group_genres(mbid: str) -> dict:
    """Fetch genres AND tags for a release-group MBID.

    Returns {"genres": str, "tags": str}, either may be '' on miss or
    on network failure. Safe to call only when an MBID is known.

    Genres are user-curated top-level categories. Tags are user-submitted
    free-form words (often noisy, e.g. "favorites", "seen live"). The two
    are kept separate here so the caller can route them to different
    storage fields: genres → `songs.genre`, tags → `songs.other_tags`.
    The future metadata editor will surface `other_tags` for the user
    to inspect and clean up.

    Shares the MB rate limit with `_lookup_musicbrainz`. On 429/503,
    retries up to _MAX_RETRIES with _BACKOFF_SECONDS between attempts.
    """
    if not mbid:
        return {"genres": "", "tags": ""}
    if _is_source_unavailable("mb"):
        return {"genres": "", "tags": ""}

    for attempt in range(_MAX_RETRIES):
        _wait_for_source("mb", _RATE_LIMIT_MB)
        try:
            import urllib.parse as _uparse  # noqa: F401
            url = f"https://musicbrainz.org/ws/2/release-group/{mbid}?inc=genres+tags&fmt=json"
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Connection": "close"})
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read().decode())
            _mark_result("mb", True)
            # No upper cap on either list — we keep everything the community
            # submitted. The user will curate via the future metadata editor.
            genres = [g["name"] for g in data.get("genres", [])]
            tags = [t["name"] for t in data.get("tags", [])]
            return {
                "genres": ", ".join(genres) if genres else "",
                "tags": ", ".join(tags) if tags else "",
            }
        except urllib.error.HTTPError as e:
            if e.code in (429, 503):
                _mark_result("mb", False)
                if attempt < _MAX_RETRIES - 1:
                    logger.warning(
                        "[Metadata] MB release-group rate-limited (HTTP %d), "
                        "attempt %d/%d, waiting %ds",
                        e.code, attempt + 1, _MAX_RETRIES, int(_BACKOFF_SECONDS),
                    )
                    time.sleep(_BACKOFF_SECONDS)
                    continue
                logger.warning(
                    "[Metadata] MB release-group rate-limited after %d attempts, giving up",
                    _MAX_RETRIES,
                )
                return {"genres": "", "tags": ""}
            logger.warning("[Metadata] MB release-group query failed: HTTP %d %s", e.code, e.reason)
            return {"genres": "", "tags": ""}
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            if attempt < _MAX_RETRIES - 1:
                logger.warning(
                    "[Metadata] MB release-group network error (%s), "
                    "attempt %d/%d, waiting %ds",
                    type(e).__name__, attempt + 1, _MAX_RETRIES, int(_BACKOFF_SECONDS),
                )
                time.sleep(_BACKOFF_SECONDS)
                continue
            logger.warning("[Metadata] MB release-group network error after %d attempts: %s",
                           _MAX_RETRIES, e)
            return {"genres": "", "tags": ""}
        except Exception as e:
            logger.debug("[Metadata] MB release-group query failed: %s", e)
            return {"genres": "", "tags": ""}
    return {"genres": "", "tags": ""}


def _lookup_musicbrainz_targeted(artist: str, album: str,
                                 cached_mbid: str,
                                 needed: set) -> tuple[Optional[Dict[str, Any]], str]:
    """Targeted MusicBrainz lookup.

    If we already have a cached_mbid, we skip the search (saves 1 request)
    and only fetch the release-group genres/tags if those are in `needed`.
    Otherwise we do a full search + release-group fetch when needed.

    Returns (release_dict_or_None, mbid_or_empty).
    """
    mb_only = needed - {"cover_art_path"}

    # Fast path: have MBID, only need cover_art_path. Nothing to do.
    if cached_mbid and not mb_only:
        return (None, cached_mbid)

    # Fast path: have MBID, only need genre / other_tags (or both).
    # Skip the search; just hit release-group endpoint directly.
    if cached_mbid and mb_only.issubset({"genre", "other_tags"}):
        rg = _mb_release_group_genres(cached_mbid)
        release = {
            "source": "musicbrainz",
            "mbid": cached_mbid,
            "artist": artist, "title": album, "year": "",
            "cover_url": None,
            "genres": rg.get("genres", ""),
            "tags": rg.get("tags", ""),
        }
        return (release, cached_mbid)

    # Fast path: nothing MB can provide
    if not mb_only and not {"cover_art_path"} & needed:
        return (None, cached_mbid)

    # Slow path: full search
    release = _mb_search_release(artist, album)
    mbid = cached_mbid
    if release:
        mbid = release.get("mbid") or mbid
        # Only do the extra release-group fetch if we actually need
        # genres or other_tags and the search didn't already provide them.
        if "genre" in needed and not release.get("genres"):
            rg = _mb_release_group_genres(release.get("mbid", ""))
            if rg.get("genres"):
                release = dict(release)
                release["genres"] = rg["genres"]
        if "other_tags" in needed and not release.get("tags"):
            rg = _mb_release_group_genres(release.get("mbid", ""))
            if rg.get("tags"):
                release = dict(release)
                release["tags"] = rg["tags"]
    return (release, mbid or "")


def _lookup_cover_art_caa(mbid: str, file_path: str, artist: str, album: str,
                          alongside: bool, custom_dir: str = "") -> Optional[str]:
    """Cover Art Archive direct lookup by MBID. Caller should already have
    verified local/embedded art is absent."""
    if not mbid:
        return None
    url = f"https://coverartarchive.org/release/{mbid}/front"
    return download_cover_art(url, artist, album, alongside, str(Path(file_path).parent), custom_dir)


def _lookup_mb_freetext(artist: str, title: str) -> Optional[Dict[str, Any]]:
    """Search MusicBrainz by artist + title as free text (recording search).
    Returns a release-shaped dict on hit, None on miss.

    Shares the MB rate limit. On 429/503, retries with backoff.
    Used as a last resort when the album name is generic/garbage.
    """
    if not (artist and title):
        return None
    if _is_source_unavailable("mb"):
        return None

    for attempt in range(_MAX_RETRIES):
        _wait_for_source("mb", _RATE_LIMIT_MB)
        try:
            import urllib.parse as _uparse
            q = f'artist:"{artist}" AND recording:"{title}"'
            url = (f"https://musicbrainz.org/ws/2/recording?query={_uparse.quote(q)}"
                    f"&fmt=json&limit=1")
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Connection": "close"})
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read().decode())
            _mark_result("mb", True)
            recordings = data.get("recordings", [])
            if not recordings:
                return None
            best = recordings[0]
            # Try to get release info from the recording's first release
            release_list = best.get("releases", [])
            mbid = ""
            if release_list:
                mbid = release_list[0].get("id", "")
            return {
                "source": "mb_freetext",
                "mbid": mbid or "",
                "title": best.get("title", title),
                "artist": artist,
                "year": "",  # recording search doesn't return year directly
                "genres": "",
                "tags": "",
                "cover_url": None,
            }
        except urllib.error.HTTPError as e:
            if e.code in (429, 503):
                _mark_result("mb", False)
                if attempt < _MAX_RETRIES - 1:
                    time.sleep(_BACKOFF_SECONDS)
                    continue
                return None
            return None
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if attempt < _MAX_RETRIES - 1:
                time.sleep(_BACKOFF_SECONDS)
                continue
            return None
        except Exception:
            return None
    return None


def parse_other_tags(other_tags: str) -> list:
    """Parse other_tags string into [(key, value), ...] pairs.

    Handles two formats:
    - Key-value pairs: "KEY: value" (from file tags)
    - Simple tags: "tagname" (from MusicBrainz) - returned as ("tagname", "")
    """
    if not other_tags:
        return []
    pairs = []
    for token in other_tags.split(","):
        token = token.strip()
        if not token:
            continue
        if ": " in token:
            key, _, value = token.partition(": ")
            pairs.append((key.strip(), value.strip()))
        elif ":" in token:
            key, _, value = token.partition(":")
            pairs.append((key.strip(), value.strip()))
    return pairs


def _fill_from_release(target: dict, release: dict, needed: set) -> None:
    """Copy any non-empty values from `release` into `target` for fields in
    `needed`. No-ops for fields outside `needed` (bandwidth friend).

    Genre and other_tags are MERGED with the existing target value, not
    overwritten. This is the "add all from every source" behavior — the
    union of tags from each source is what ends up in the target. The
    future metadata editor will let the user prune the merged set.
    """
    if not release:
        return
    if "artist" in needed and release.get("artist"):
        target["artist"] = release["artist"]
    if "album" in needed and release.get("title"):
        target["album"] = release["title"]
    if "year" in needed and release.get("year"):
        try:
            y = int(str(release["year"])[:4])
            if y > 0:
                target["year"] = y
        except (ValueError, TypeError):
            pass
    if "genre" in needed and release.get("genres"):
        merged = _join_token_set(
            _parse_token_set(target.get("genre")),
            _parse_token_set(release["genres"]),
        )
        if merged:
            target["genre"] = merged
    if "other_tags" in needed and release.get("tags"):
        merged = _join_token_set(
            _parse_token_set(target.get("other_tags")),
            _parse_token_set(release["tags"]),
        )
        if merged:
            target["other_tags"] = merged
    # cover_url handling is done by the caller because it requires the
    # local/embedded check + actual download


# ── Multi-source lookup ─────────────────────────────────────────────

def lookup_album(artist: str, album: str) -> Optional[Dict[str, Any]]:
    """Query metadata sources for a release by artist+album.

    Queries MusicBrainz for a release by artist + album.
    Results are cached per source so repeated queries are instant.
    """
    result = _lookup_musicbrainz(artist, album)
    if result:
        return result
    return None


def search_metadata(artist: str, album: str, title: str, is_album: bool) -> list[dict]:
    """Search MusicBrainz for metadata matches. Returns a list of result dicts.

    For album searches: queries release endpoint with artist+album.
    For song searches: queries recording endpoint with artist+title.
    Each result: {mbid, title, artist, album, year, genres, tags, cover_url, source}
    """
    results: list[dict] = []
    if _is_source_unavailable("mb"):
        return results
    import urllib.parse as _uparse
    try:
        if is_album:
            query = f'artist:"{artist}" AND release:"{album}"'
            url = f"{_MB_URL}?query={_uparse.quote(query)}&fmt=json&limit=10&inc=release-groups"
        else:
            query = f'artist:"{artist}" AND recording:"{title}"'
            url = f"https://musicbrainz.org/ws/2/recording/?query={_uparse.quote(query)}&fmt=json&limit=10&inc=release-groups"
        _wait_for_source("mb", _RATE_LIMIT_MB)
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Connection": "close"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode())
        _mark_result("mb", True)
        if is_album:
            releases = data.get("releases", [])
            for r in releases:
                mbid = r.get("id", "")
                rg = r.get("release-group", {})
                rg_mbid = rg.get("id", "") if isinstance(rg, dict) else ""
                ac_search = r.get("artist-credit")
                artist_name = ac_search[0].get("name", artist) if ac_search else artist
                artist_mbid = ac_search[0].get("artist", {}).get("id") if ac_search else None
                result = {
                    "mbid": mbid,
                    "rg_mbid": rg_mbid,
                    "title": r.get("title", album),
                    "artist": artist_name,
                    "album": r.get("title", album),
                    "year": r.get("date", "")[:4] if r.get("date") else "",
                    "genres": "",
                    "tags": "",
                    "cover_url": _CA_URL.format(mbid=mbid) if mbid else None,
                    "source": "musicbrainz",
                }
                if artist_mbid and artist_name:
                    try:
                        from app.library import store_artist_mbid as _sam
                        _sam(artist_name, artist_mbid)
                    except Exception:
                        pass
                results.append(result)
        else:
            recordings = data.get("recordings", [])
            for r in recordings:
                mbid = r.get("id", "")
                first_release = r.get("releases", [{}])[0] if r.get("releases") else {}
                rg = first_release.get("release-group", {})
                rg_mbid = rg.get("id", "") if isinstance(rg, dict) else ""
                ac_rec = r.get("artist-credit")
                artist_name = ac_rec[0].get("name", artist) if ac_rec else artist
                artist_mbid = ac_rec[0].get("artist", {}).get("id") if ac_rec else None
                result = {
                    "mbid": mbid,
                    "rg_mbid": rg_mbid,
                    "title": r.get("title", title),
                    "artist": artist_name,
                    "album": first_release.get("title", ""),
                    "year": first_release.get("date", "")[:4] if first_release.get("date") else "",
                    "genres": "",
                    "tags": "",
                    "cover_url": None,
                    "source": "musicbrainz",
                }
                if artist_mbid and artist_name:
                    try:
                        from app.library import store_artist_mbid as _sam
                        _sam(artist_name, artist_mbid)
                    except Exception:
                        pass
                results.append(result)
    except Exception as e:
        logger.warning("[Metadata] search_metadata query failed: %s", e)
        return [{"error": "Service temporarily unavailable. Please try again later."}]
    return results


def get_release_group_genres(mbid: str) -> dict:
    """Fetch genres and tags for a release-group MBID. Returns {genres, tags}."""
    if not mbid:
        return {"genres": "", "tags": ""}
    return _mb_release_group_genres(mbid)


def search_cover_art(artist: str, album: str) -> list[dict]:
    """Search MusicBrainz for cover art URLs.
    Returns [{url, source}, ...]. Does NOT download — URLs only."""
    results: list[dict] = []
    seen: set[str] = set()

    mb_result = _lookup_musicbrainz(artist, album)
    if mb_result and mb_result.get("cover_url"):
        url = mb_result["cover_url"]
        if url not in seen:
            seen.add(url)
            results.append({"url": url, "source": "MusicBrainz"})

    return results


def download_and_commit_cover(song_id: int, cover_url: str, apply_to_album: bool = False) -> str | None:
    """Download a cover from URL, commit to final location, update DB.
    Returns the final cover path or None."""
    conn = _connect()
    try:
        song = conn.execute("SELECT * FROM songs WHERE id = ?", (song_id,)).fetchone()
        if not song:
            return None
        song = dict(song)
        artist = song.get("artist", "") or ""
        album = song.get("album", "") or ""
        file_path = song.get("file_path", "")
        if not file_path:
            return None

        music_dir = str(Path(file_path).parent)
        art_mode = True
        custom_dir = ""
        try:
            config = json.loads(_CONFIG_FILE.read_text(encoding="utf-8"))
            art_mode = config.get("album_art_alongside", False)
            custom_dir = config.get("album_art_custom_path", "")
        except Exception:
            pass

        pending = download_cover_art(cover_url, artist, album, art_mode, music_dir, custom_dir)
        if not pending:
            return None
    finally:
        conn.close()

    if art_mode:
        final = _copy_to_final(pending, music_dir, f"{artist}_{album}.jpg")
    else:
        _COVERS_DIR_DEFAULT.mkdir(parents=True, exist_ok=True)
        final = str(_COVERS_DIR_DEFAULT / f"{artist}_{album}.jpg")
        try:
            import shutil
            shutil.copy2(pending, final)
        except Exception:
            final = ""
    if not final:
        return None

    conn = _connect()
    try:
        if apply_to_album:
            _update_songs_cover_art(music_dir, final)
        else:
            conn.execute("UPDATE songs SET cover_art_path = ? WHERE id = ?", (final, song_id))
            conn.commit()
    finally:
        conn.close()
    return final


def download_cover_to_disk(song_id: int, cover_url: str) -> str | None:
    """Download cover from URL to disk, return local path. Does NOT update DB."""
    conn = _connect()
    try:
        song = conn.execute("SELECT * FROM songs WHERE id = ?", (song_id,)).fetchone()
        if not song:
            return None
        song = dict(song)
        artist = song.get("artist", "") or ""
        album = song.get("album", "") or ""
        file_path = song.get("file_path", "")
        if not file_path:
            return None

        music_dir = str(Path(file_path).parent)
        art_mode = True
        custom_dir = ""
        try:
            config = json.loads(_CONFIG_FILE.read_text(encoding="utf-8"))
            art_mode = config.get("album_art_alongside", False)
            custom_dir = config.get("album_art_custom_path", "")
        except Exception:
            pass

        pending = download_cover_art(cover_url, artist, album, art_mode, music_dir, custom_dir)
        if not pending:
            return None
    finally:
        conn.close()

    if art_mode:
        final = _copy_to_final(pending, music_dir, f"{artist}_{album}.jpg")
    else:
        _COVERS_DIR_DEFAULT.mkdir(parents=True, exist_ok=True)
        final = str(_COVERS_DIR_DEFAULT / f"{artist}_{album}.jpg")
        try:
            import shutil
            shutil.copy2(pending, final)
        except Exception:
            final = ""
    return final if final else None


# Monkey-patch Bing image search to respect safesearch
# Bing's ddgs engine ignores the safesearch parameter (no-op).
# Bing's API supports 'adlt' (Adult filter): 'strict', 'moderate', 'off'.
try:
    from ddgs.engines.bing_images import BingImages as _BingImages
    _orig_bing_payload = _BingImages.build_payload

    def _patched_bing_payload(self, query, region, safesearch, timelimit, page=1, **kwargs):
        payload = _orig_bing_payload(self, query, region, safesearch, timelimit, page, **kwargs)
        if safesearch.lower() == 'on':
            payload['adlt'] = 'strict'
        return payload

    _BingImages.build_payload = _patched_bing_payload
except Exception:
    pass  # Non-critical — only affects Bing fallback, DDG covers most cases


def search_images(query: str, max_results: int = 20) -> list[dict]:
    """Search DuckDuckGo for images. Returns [{url, thumbnail}]."""
    try:
        from ddgs import DDGS
        results = DDGS().images(query, max_results=max_results, safesearch='on')
        return [
            {"url": r.get("image", ""), "thumbnail": r.get("thumbnail", r.get("image", ""))}
            for r in results
            if r.get("image")
        ]
    except Exception as e:
        logger.warning("[Metadata] DDG image search failed: %s", e)
        return []


# ── Cover art download ──────────────────────────────────────────────

def download_cover_art(cover_url: str, artist: str, album: str, alongside_music: bool = False,
                       music_root: str = "", custom_dir: str = "") -> Optional[str]:
    """Download cover art to a mirrored pending directory, then return the path.

    Pending structure mirrors the music directory tree:
      ~/.config/Aria/covers/_pending/{relative_path}/{artist}_{album}.jpg

    This lets _commit_covers scan each directory for conflicts (multiple
    covers in one folder = two albums competing for cover.jpg).
    """
    if not cover_url:
        return None

    # SSRF guard: only fetch public http(s) URLs (no file://, no localhost,
    # no private/loopback IPs). Cover URLs can originate from the webview.
    if not _is_safe_cover_url(cover_url):
        logger.warning("[Metadata] Rejected unsafe cover URL: %s", cover_url)
        return None

    safe = f"{artist}_{album}".replace("/", "_").replace(" ", "_")[:100] + ".jpg"

    # Mirror the music directory tree under _pending
    if music_root:
        try:
            rel = str(Path(music_root).relative_to("/"))
        except ValueError:
            rel = music_root.lstrip("/")
    else:
        rel = "unknown"
    pending_dir = _PENDING_DIR / rel
    pending_dir.mkdir(parents=True, exist_ok=True)
    dest = pending_dir / safe

    if dest.exists():
        return str(dest)

    try:
        req = urllib.request.Request(cover_url, headers={"User-Agent": USER_AGENT, "Connection": "close"})
        with urllib.request.urlopen(req, timeout=15) as resp:
            ct = resp.headers.get("Content-Type", "")
            if resp.status == 200 and ("image" in ct or "octet-stream" in ct):
                dest.write_bytes(resp.read())
                logger.info("[Metadata] Cover art cached: %s", dest)
                return str(dest)
    except Exception as e:
        logger.warning("[Metadata] Cover art download failed for %s: %s", cover_url, e)
    return None


def _copy_to_final(src: str, music_dir: str, target_name: str) -> str:
    """Copy a cover from pending to its final location. Returns final path."""
    dest = Path(music_dir) / target_name
    dest.parent.mkdir(parents=True, exist_ok=True)
    try:
        import shutil
        shutil.copy2(src, dest)
        logger.info("[Metadata] Cover art committed: %s", dest)
        return str(dest)
    except Exception as e:
        logger.warning("[Metadata] Cover commit failed: %s", e)
    return ""


def _update_songs_cover_art(music_dir: str, cover_path: str) -> int:
    """Update cover_art_path for all songs whose file_path is in music_dir."""
    conn = _connect()
    try:
        cur = conn.execute(
            "UPDATE songs SET cover_art_path = ? "
            "WHERE file_path LIKE ? OR file_path = ?",
            (cover_path, music_dir.rstrip("/") + "/%", music_dir.rstrip("/")),
        )
        conn.commit()
        return cur.rowcount
    finally:
        conn.close()


def _needs_cover_in_dir(music_dir: str) -> bool:
    """Check if any song in the directory needs a cover (empty or 'not-found')."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT 1 FROM songs WHERE (file_path LIKE ? OR file_path = ?) "
            "AND (cover_art_path IS NULL OR cover_art_path = '' OR cover_art_path = 'not-found') "
            "LIMIT 1",
            (music_dir.rstrip("/") + "/%", music_dir.rstrip("/")),
        ).fetchone()
        return row is not None
    finally:
        conn.close()


def _commit_covers(alongside: bool = False):
    """Walk the pending tree. Single-cover dirs → commit. Multi-cover → conflict.

    Pending structure mirrors the music directory tree:
      _pending/{relative_path}/{artist}_{album}.jpg
    """
    if not _PENDING_DIR.is_dir():
        return []

    conflicts = []
    for root, dirs, files in os.walk(str(_PENDING_DIR)):
        jpgs = sorted(f for f in files if f.endswith('.jpg'))
        if not jpgs:
            continue

        pending_subdir = Path(root)
        rel = pending_subdir.relative_to(_PENDING_DIR)
        music_dir = Path("/") / rel

        if len(jpgs) == 1:
            src = str(pending_subdir / jpgs[0])
            # Skip if all songs already have valid covers
            if not _needs_cover_in_dir(str(music_dir)):
                logger.info("[Metadata] Skipping cover commit — all songs in %s already have covers", music_dir)
                try: Path(src).unlink()
                except OSError: pass
                try: pending_subdir.rmdir()
                except OSError: pass
                continue
            if alongside:
                final = str(music_dir / "cover.jpg")
                _copy_to_final(src, str(music_dir), "cover.jpg")
            else:
                # Store in app data covers directory, NOT the music directory
                _COVERS_DIR_DEFAULT.mkdir(parents=True, exist_ok=True)
                final = str(_COVERS_DIR_DEFAULT / jpgs[0])
                try:
                    import shutil
                    shutil.copy2(src, str(_COVERS_DIR_DEFAULT / jpgs[0]))
                    logger.info("[Metadata] Cover art committed to data dir: %s", final)
                except Exception as e:
                    logger.warning("[Metadata] Cover commit to data dir failed: %s", e)
                    final = ""
            # Only update DB if the target file actually exists on disk
            if final and Path(final).is_file():
                _update_songs_cover_art(str(music_dir), final)
            else:
                logger.warning("[Metadata] Skipping cover DB update — file not found: %s", final)
            try: Path(src).unlink()
            except OSError: pass
            try: pending_subdir.rmdir()
            except OSError: pass
        elif len(jpgs) > 1:
            albums = []
            for fname in jpgs:
                stem = Path(fname).stem
                albums.append({
                    "artist": stem.replace("_", " "),
                    "album": stem.replace("_", " "),
                    "pending_path": str(pending_subdir / fname),
                })
            conflicts.append({"dir_path": str(music_dir), "albums": albums})

    return conflicts


def _auto_commit_stale(alongside: bool = False):
    """Auto-commit pending covers older than 24 hours using 'Keep Both'."""
    if not _PENDING_DIR.is_dir():
        return
    cutoff = time.time() - 86400
    for root, dirs, files in os.walk(str(_PENDING_DIR)):
        jpgs = sorted(f for f in files if f.endswith('.jpg'))
        if not jpgs:
            continue
        pending_subdir = Path(root)
        rel = pending_subdir.relative_to(_PENDING_DIR)
        music_dir = Path("/") / rel
        all_stale = True
        for fname in jpgs:
            try:
                if (pending_subdir / fname).stat().st_mtime > cutoff:
                    all_stale = False
                    break
            except OSError:
                all_stale = False
                break
        if not all_stale:
            continue
        # Auto-commit: keep both with unique names
        committed_names = set()
        target_dir = str(music_dir) if alongside else str(_COVERS_DIR_DEFAULT)
        target_path = Path(target_dir)
        target_path.mkdir(parents=True, exist_ok=True)
        for fname in jpgs:
            src = str(pending_subdir / fname)
            if alongside:
                _copy_to_final(src, str(music_dir), fname)
                check_path = music_dir / fname
            else:
                try:
                    import shutil
                    shutil.copy2(src, str(target_path / fname))
                    logger.info("[Metadata] Auto-commit cover to data dir: %s", target_path / fname)
                except Exception as e:
                    logger.warning("[Metadata] Auto-commit cover to data dir failed: %s", e)
                check_path = target_path / fname
            if check_path.is_file():
                committed_names.add(fname)
            try: Path(src).unlink()
            except OSError: pass
        if not committed_names:
            try: pending_subdir.rmdir()
            except OSError: pass
            continue
        # Match songs to their correct covers by artist/album
        conn = _connect()
        try:
            rows = conn.execute(
                "SELECT id, file_path, artist, album FROM songs "
                "WHERE file_path LIKE ? OR file_path = ?",
                (str(music_dir).rstrip("/") + "/%", str(music_dir).rstrip("/")),
            ).fetchall()
            for row in rows:
                expected = (f"{row['artist']}_{row['album']}"
                            .replace("/", "_").replace(" ", "_")[:100] + ".jpg")
                matched = expected in committed_names
                if matched:
                    cover_path = str(target_path / expected)
                    conn.execute(
                        "UPDATE songs SET cover_art_path = ? WHERE id = ?",
                        (cover_path, row["id"]),
                    )
            conn.commit()
        finally:
            conn.close()
        try: pending_subdir.rmdir()
        except OSError: pass


def migrate_cover_storage(new_alongside: bool) -> dict:
    """Migrate cover art files when the storage setting changes.

    new_alongside=True:  move covers from data dir to music dirs (as cover.jpg)
    new_alongside=False: move covers from music dirs to data dir

    Returns {migrated: N, errors: N}
    """
    conn = _connect()
    migrated = 0
    errors = 0
    try:
        rows = conn.execute(
            "SELECT id, file_path, cover_art_path FROM songs "
            "WHERE cover_art_path IS NOT NULL AND cover_art_path != '' "
            "AND cover_art_path != 'not-found'"
        ).fetchall()
        # Group songs by their current cover_art_path to batch moves
        cover_map: Dict[str, list] = {}
        for row in rows:
            cp = row["cover_art_path"]
            if cp not in cover_map:
                cover_map[cp] = []
            cover_map[cp].append(row)

        for cover_path, songs in cover_map.items():
            src = Path(cover_path)
            if not src.is_file():
                continue

            if new_alongside:
                # Move from data dir → music dir (as cover.jpg)
                # Use the first song's file_path to determine the music directory
                music_dir = Path(songs[0]["file_path"]).parent
                dest = music_dir / "cover.jpg"
                if str(src) == str(dest):
                    continue  # Already in the right place
            else:
                # Move from music dir → data dir
                _COVERS_DIR_DEFAULT.mkdir(parents=True, exist_ok=True)
                dest = _COVERS_DIR_DEFAULT / src.name
                if str(src) == str(dest):
                    continue  # Already in the right place

            try:
                import shutil
                shutil.copy2(str(src), str(dest))
                # Update all songs that reference this cover
                new_path = str(dest)
                conn.execute(
                    "UPDATE songs SET cover_art_path = ? WHERE cover_art_path = ?",
                    (new_path, cover_path),
                )
                migrated += 1
                logger.info("[Metadata] Migrated cover: %s → %s", cover_path, dest)
            except Exception as e:
                errors += 1
                logger.warning("[Metadata] Cover migration failed: %s → %s: %s", cover_path, dest, e)

        conn.commit()
    finally:
        conn.close()
    logger.info("[Metadata] Cover migration complete: %d migrated, %d errors", migrated, errors)
    return {"migrated": migrated, "errors": errors}


def resolve_cover_conflict(dir_path: str, choice: str, alongside: bool = False) -> dict:
    """Resolve a cover art conflict by moving/copying pending files.

    choice: 'first'  — commit first album as cover.jpg, delete second
            'second' — commit second album as cover.jpg, delete first
            'both'   — commit both with unique names, no cover.jpg

    Returns dict: {committed: [str], deleted: [str]}
    """
    committed = []
    deleted = []

    if not _PENDING_DIR.is_dir():
        return {"committed": [], "deleted": []}

    # Find the pending subdir for this music directory
    try:
        rel = str(Path(dir_path).relative_to("/"))
    except ValueError:
        rel = dir_path.lstrip("/")
    pending_subdir = _PENDING_DIR / rel
    if not pending_subdir.is_dir():
        return {"committed": [], "deleted": []}

    # Determine target directory based on alongside setting
    if alongside:
        target_dir = Path(dir_path)
    else:
        target_dir = _COVERS_DIR_DEFAULT
        target_dir.mkdir(parents=True, exist_ok=True)

    def _commit_one(jpg_path: Path, target_name: str) -> str:
        if alongside:
            return _copy_to_final(str(jpg_path), dir_path, target_name)
        else:
            try:
                import shutil
                dest = str(target_dir / target_name)
                shutil.copy2(str(jpg_path), dest)
                logger.info("[Metadata] Cover committed to data dir: %s", dest)
                return dest
            except Exception as e:
                logger.warning("[Metadata] Cover commit to data dir failed: %s", e)
                return ""

    jpgs = sorted(pending_subdir.glob("*.jpg"))
    if len(jpgs) < 2:
        for jpg in jpgs:
            committed.append(_commit_one(jpg, jpg.name))
            try: jpg.unlink()
            except OSError: pass
        try: pending_subdir.rmdir()
        except OSError: pass
        target = str(target_dir / jpgs[0].name)
        if Path(target).is_file():
            _update_songs_cover_art(dir_path, target)
        return {"committed": committed, "deleted": deleted}

    first, second = jpgs[0], jpgs[1]

    if choice == "first":
        committed.append(_commit_one(first, "cover.jpg"))
        committed.append(_commit_one(first, first.name))
        try: second.unlink(); deleted.append(str(second))
        except OSError: pass
        target = str(target_dir / "cover.jpg")
        if Path(target).is_file():
            _update_songs_cover_art(dir_path, target)
    elif choice == "second":
        try: first.unlink(); deleted.append(str(first))
        except OSError: pass
        committed.append(_commit_one(second, "cover.jpg"))
        committed.append(_commit_one(second, second.name))
        target = str(target_dir / "cover.jpg")
        if Path(target).is_file():
            _update_songs_cover_art(dir_path, target)
    elif choice == "both":
        committed_names = set()
        for jpg in jpgs:
            committed.append(_commit_one(jpg, jpg.name))
            committed_names.add(jpg.name)
            try: jpg.unlink()
            except OSError: pass
        # Match each song to its correct cover by artist/album
        conn = _connect()
        try:
            rows = conn.execute(
                "SELECT id, file_path, artist, album FROM songs "
                "WHERE file_path LIKE ? OR file_path = ?",
                (dir_path.rstrip("/") + "/%", dir_path.rstrip("/")),
            ).fetchall()
            for row in rows:
                expected = (f"{row['artist']}_{row['album']}"
                            .replace("/", "_").replace(" ", "_")[:100] + ".jpg")
                matched = expected in committed_names
                if matched:
                    cover_path = str(target_dir / expected)
                    conn.execute(
                        "UPDATE songs SET cover_art_path = ? WHERE id = ?",
                        (cover_path, row["id"]),
                    )
            conn.commit()
        finally:
            conn.close()

    try: pending_subdir.rmdir()
    except OSError: pass
    return {"committed": committed, "deleted": deleted}


# ── Enhancement Worker ──────────────────────────────────────────────

class EnhancementWorker(QThread):
    """Background worker that processes the enhancement_queue table.

    Emits:
      progress(current, total, status) — for JS progress display
      cover_conflicts(list) — directories with competing cover.jpg files

    Uses an in-memory album-level cache so that all songs from the same
    (artist, album) pair share a single set of API calls. The cache
    lives for the duration of the scan run.
    """

    progress = pyqtSignal(int, int, str)
    cover_conflicts = pyqtSignal(list)
    metadata_absent_changed = pyqtSignal()

    def __init__(self, album_art_alongside: bool = False, album_art_custom_path: str = "", parent=None):
        super().__init__(parent)
        self._stop = False
        self._album_art_alongside = album_art_alongside
        self._album_art_custom_path = album_art_custom_path
        self._conflicts_emitted = False
        self._startup_idle_count = 0  # Skip first few idle loops for JS to load
        self._get_config = lambda: {"alongside": False, "custom": ""}
        # Album-level cache: {(artist, album) -> dict of source responses}
        self._album_cache: dict = {}

    def stop(self):
        self._stop = True

    def _fetch_album_data(self, artist: str, album: str, cleaned_album: str,
                          file_path: str, missing: list[str]) -> dict:
        """Fetch MB data for an (artist, album) pair. Caches the
        result in self._album_cache. Returns a dict with keys:
          mb_release, mb_mbid, caa_cover

        The first song in an album group pays the network cost.
        Subsequent songs get the cached result for free.
        """
        cache_key = f"{artist}|{album}"
        if cache_key in self._album_cache:
            return self._album_cache[cache_key]

        cached: dict = {
            "mb_release": None,
            "mb_mbid": None,
            "caa_cover": "",
        }

        need_genre = "genre" in missing
        need_cover = "cover_art_path" in missing
        need_year = "year" in missing
        # Fields that album search can fill
        need_album_data = bool(
            {"artist", "album", "year", "genre", "other_tags"} & set(missing)
        )

        is_generic = cleaned_album.lower() in _GENERIC_ALBUM_NAMES
        is_soundtrack = _is_soundtrack_album(cleaned_album)
        skip_album_search = is_generic or is_soundtrack

        # ── MB album search (skip if album is generic or soundtrack) ──
        if not skip_album_search and (need_album_data or need_cover or need_genre):
            lookup_name = cleaned_album or album
            try:
                release, mbid = _lookup_musicbrainz_targeted(
                    artist, lookup_name, "", need_album_data and set(missing)
                )
            except Exception:
                release, mbid = None, ""
            if mbid:
                cached["mb_mbid"] = mbid
            if release:
                cached["mb_release"] = release

        # ── CAA cover art (if we have an MBID) ──────────────────────
        if need_cover and cached["mb_mbid"]:
            try:
                cached["caa_cover"] = _lookup_cover_art_caa(
                    cached["mb_mbid"], file_path,
                    artist or "Unknown", album or "Unknown",
                    self._album_art_alongside, self._album_art_custom_path,
                ) or ""
            except Exception:
                pass

        self._album_cache[cache_key] = cached
        return cached

    def _prefetch_album_data(self):
        """Pre-fetch album data for all pending songs to warm the cache.

        Queries all pending songs, extracts unique (artist, album) pairs,
        and fetches MusicBrainz data for each pair. This eliminates the
        'first song per album' latency during the main processing loop.
        """
        try:
            conn = _connect()
            try:
                rows = conn.execute(
                    "SELECT DISTINCT s.artist, s.album "
                    "FROM enhancement_queue q JOIN songs s ON q.song_id = s.id "
                    "WHERE q.status = 'pending' AND s.artist != '' AND s.album != ''"
                ).fetchall()
            finally:
                conn.close()

            if not rows:
                return

            print(f"[Metadata] Pre-fetching album data for {len(rows)} unique albums...")
            prefetched = 0
            for row in rows:
                if self._stop:
                    break
                artist = row["artist"]
                album = row["album"]
                cache_key = f"{artist}|{album}"
                if cache_key in self._album_cache:
                    continue

                _, cleaned_album = _clean_album_for_lookup(artist, album)
                # Use a placeholder for missing fields and file_path
                # The actual per-song fields will be handled in the main loop
                self._fetch_album_data(
                    artist, album, cleaned_album,
                    "",  # no file_path needed for album-level fetch
                    ["artist", "album", "year", "genre", "cover_art_path"],
                )
                prefetched += 1
                # Small delay to be polite to APIs
                time.sleep(0.1)

            print(f"[Metadata] Pre-fetched {prefetched} album caches")
        except Exception as e:
            print(f"[Metadata] Album pre-fetch failed: {e}")

    def run(self):
        import json as _json
        from collections import defaultdict

        print(f"[EnhancementWorker] START — album-level processing")

        # Pre-fetch album data for all pending songs to warm the cache
        self._prefetch_album_data()

        while not self._stop:
            # Refresh album art config from the bridge cache
            cfg = self._get_config()
            self._album_art_alongside = cfg.get("alongside", False)
            self._album_art_custom_path = cfg.get("custom", "")

            # ── Step 1: Fetch ALL pending songs and group by album ──
            try:
                all_songs = _get_all_pending_songs()
            except Exception as e:
                print(f"[EnhancementWorker] Failed to fetch pending songs: {e}")
                time.sleep(5)
                continue

            if not all_songs:
                # Don't emit "done" here — the ScanWorker is still running
                # and its progress signals control the progress bar.
                self._startup_idle_count += 1
                if self._startup_idle_count >= 3:
                    self._emit_conflicts()
                time.sleep(1)
                continue

            # Group songs by (artist, album)
            album_groups = defaultdict(list)
            for song in all_songs:
                # Get artist/album from the song row
                artist = song.get("artist", "") or ""
                album = song.get("album", "") or ""
                album_groups[(artist, album)].append(song)

            total_songs = len(all_songs)
            total_albums = len(album_groups)
            done_count = 0
            print(f"[EnhancementWorker] {total_songs} songs in {total_albums} albums to process")

            # ── Step 2: Process each album group ──
            for (artist, album), songs in album_groups.items():
                if self._stop:
                    break

                # Fetch album data once for the entire group
                _, cleaned_album = _clean_album_for_lookup(artist, album)
                # Use first song's file path for the album fetch (needed for CAA cover)
                first_file = songs[0].get("file_path", "")
                missing_fields = ["artist", "album", "year", "genre", "cover_art_path"]
                album_data = self._fetch_album_data(
                    artist, album, cleaned_album,
                    first_file, missing_fields,
                )

                # ── Process each song in this album group ──
                for song in songs:
                    if self._stop:
                        break

                    song_id = song["song_id"]
                    mark_processing(song_id)
                    done_count += 1
                    song_name = song.get("file_name") or Path(song.get("file_path", "")).name
                    self.progress.emit(done_count, total_songs,
                                       f"Scanning {done_count}/{total_songs} — {song_name}")
                    self._conflicts_emitted = False

                    attempts = increment_attempt(song_id)
                    if attempts > _MAX_ATTEMPTS:
                        logger.warning("[Metadata] Skipping song %d after %d attempts",
                                       song_id, attempts - 1)
                        mark_skipped(song_id)
                        continue

                    try:
                        # Import file tags into DB before attempting online lookups
                        from app.library import import_file_tags_to_db as _iftd, get_song as _gs
                        db_pre = _gs(song_id) or {}
                        if db_pre and song.get("file_path"):
                            _iftd(song_id, song["file_path"], db_pre,
                                  check_bpm_key=bool(song.get("detect_features")),
                                  include_other_tags=True)

                        missing_raw = song.get("missing_fields", "") or ""
                        try:
                            missing = _json.loads(missing_raw) if missing_raw else None
                        except (ValueError, TypeError):
                            missing = None

                        # scope: 'fast' = album-level lookups only; per-song
                        # fallback only when the song has no album to group by.
                        scope = song.get("scope") or "full"
                        has_album = bool(song.get("artist", "") or "") and bool(song.get("album", "") or "")
                        allow_fallback = (scope == "full") or not has_album

                        if missing is None:
                            # Queued without a field list (legacy rows / import
                            # that had no parsed fields). 'fast' scope skips the
                            # online work for songs that have an album.
                            if allow_fallback:
                                meta = enhance_song(
                                    song["file_path"],
                                    song.get("artist", ""),
                                    song.get("album", ""),
                                    song.get("title", ""),
                                    self._album_art_alongside,
                                    self._album_art_custom_path,
                                )
                            else:
                                meta = {}
                        elif not missing:
                            # Empty field list (e.g. queued for BPM/key only):
                            # nothing online to do; local steps below
                            # (bpm/key, artist image) still run.
                            meta = {}
                        else:
                            from app.library import get_song
                            db_row = get_song(song_id) or {}

                            # Build cached_mbid dict for enhance_song_targeted
                            cached_mbid = album_data.get("mb_mbid") or ""

                            meta = enhance_song_targeted(
                                song["file_path"],
                                db_row,
                                missing,
                                self._album_art_alongside,
                                self._album_art_custom_path,
                                cached_mb_release=album_data.get("mb_release"),
                                cached_caa_cover=album_data.get("caa_cover") or None,
                                cached_mb_mbid=cached_mbid,
                                cleaned_album=cleaned_album,
                                allow_song_fallback=allow_fallback,
                            )

                        # Run BPM/key detection if the queue row was tagged for it
                        if song.get("detect_features") and not meta.get("bpm"):
                            try:
                                from app.library import _detect_bpm
                                bpm = _detect_bpm(Path(song["file_path"]))
                                if bpm and bpm > 0:
                                    meta["bpm"] = bpm
                            except Exception:
                                pass
                        if song.get("detect_features") and not meta.get("key_signature"):
                            try:
                                from app.library import _detect_key
                                key = _detect_key(Path(song["file_path"]))
                                if key:
                                    meta["key_signature"] = key
                            except Exception:
                                pass

                        if meta:
                            update_song_in_db(song_id, meta)
                            # Check if online fields are still missing after the update
                            _ONLINE_FIELDS = {"artist", "album", "year", "genre", "cover_art_path"}
                            if self._get_config().get("metadata_skip_absent", True):
                                try:
                                    db_row = _gs(song_id) or {}
                                    still_missing = [k for k in _ONLINE_FIELDS if not db_row.get(k)]
                                    if still_missing:
                                        conn = _connect()
                                        conn.execute(
                                            "UPDATE songs SET metadata_absent = 1 WHERE id = ?",
                                            (song_id,),
                                        )
                                        conn.commit()
                                        conn.close()
                                        self.metadata_absent_changed.emit()
                                except Exception:
                                    pass
                        elif self._get_config().get("metadata_skip_absent", True):
                            _ONLINE_FIELDS = {"artist", "album", "year", "genre", "cover_art_path"}
                            try:
                                conn = _connect()
                                conn.execute(
                                    "UPDATE songs SET metadata_absent = 1 WHERE id = ?",
                                    (song_id,),
                                )
                                conn.commit()
                                conn.close()
                                self.metadata_absent_changed.emit()
                            except Exception:
                                pass

                        # Fetch the artist image AFTER metadata is written so we
                        # use the corrected artist name (lookup may have fixed it).
                        if song.get("fetch_artist_images"):
                            try:
                                from app.library import get_song as _gs_img
                                cur_artist = (_gs_img(song_id) or {}).get("artist") or song.get("artist") or ""
                                if cur_artist:
                                    from app.library import get_artist_mbid as _gam
                                    mbid = _gam(cur_artist) or ""
                                    fetch_artist_data(cur_artist, mbid)
                            except Exception:
                                pass
                        mark_done(song_id)
                    except Exception as e:
                        import traceback
                        logger.warning("[Metadata] Enhancement failed for song %d: %s\n%s",
                                       song_id, e, traceback.format_exc())
                        mark_skipped(song_id)

            print(f"[EnhancementWorker] Batch complete: {done_count}/{total_songs} songs processed")
            self._startup_idle_count += 1
            if self._startup_idle_count >= 3:
                self._emit_conflicts()
            time.sleep(1)

        self._emit_conflicts()

    def _emit_conflicts(self):
        """Commit pending covers and emit any conflicts to JS (once per batch)."""
        if self._conflicts_emitted:
            return
        conflicts = _commit_covers(self._album_art_alongside)
        _auto_commit_stale(self._album_art_alongside)
        if conflicts:
            self.cover_conflicts.emit(conflicts)
        self._conflicts_emitted = True

    def set_album_art_mode(self, alongside: bool, custom_path: str = ""):
        self._album_art_alongside = alongside
        self._album_art_custom_path = custom_path


def enhance_song(file_path: str, existing_artist: str, existing_album: str, existing_title: str,
                 album_art_alongside: bool = False, album_art_custom_path: str = "") -> Dict[str, Any]:
    """Enhance a single song's metadata.

    Returns a dict with keys: artist, album, title, track_num, genre, year, bpm, key_signature.
    The caller is responsible for writing to the database.

    The result also includes the *_inferred flags (artist_inferred,
    album_inferred, title_inferred) describing which fields were filled
    from folder structure. update_song_in_db uses these to allow safe
    overwrites of inferred (folder-guessed) data on subsequent lookups.
    """
    result = {"artist": existing_artist, "album": existing_album,
              "title": existing_title, "track_num": None,
              "bpm": None, "key_signature": None, "genre": "", "year": None,
              "other_tags": "",
              "cover_art_path": "",
              "artist_inferred": 0, "album_inferred": 0, "title_inferred": 0}

    # If we already have artist+album, skip inference but still try lookup
    if not has_enhanceable_metadata(existing_artist, existing_album):
        inferred = infer_context(file_path, existing_artist, existing_album, existing_title)
        # Don't overwrite with inferred folder names if the file is
        # in an organized structure (track prefix) — the file likely
        # has real metadata that ffprobe couldn't read.
        stem = Path(file_path).stem
        if _TRACK_RE.match(stem) and not existing_artist and not existing_album and not existing_title:
            pass  # Keep existing blanks — don't overwrite with folder names
        else:
            result["artist"] = inferred["artist"]
            result["album"] = inferred["album"]
            if not existing_title:
                result["title"] = inferred["title"]
            if inferred["track_num"] is not None:
                result["track_num"] = inferred["track_num"]
            # Track which fields were inferred
            for f in inferred.get("inferred", set()):
                result[f"{f}_inferred"] = 1

    if not has_enhanceable_metadata(result["artist"], result["album"]):
        print(f"[aria-player] ENHANCE_SONG: setting cover_art_path='not-found' (no enhanceable metadata) for {file_path}", flush=True)
        result["cover_art_path"] = "not-found"
        return result

    # Try MusicBrainz for metadata, filling gaps progressively.
    sources = [_lookup_musicbrainz]
    for lookup_fn in sources:
        release = lookup_fn(result["artist"], result["album"])
        if not release:
            continue

        # Fill any gaps this source can provide
        if not existing_artist and release.get("artist"):
            result["artist"] = release["artist"]
        if not existing_album and release.get("title"):
            result["album"] = release["title"]
        # Genre: union of all sources' contributions, not overwrite.
        if release.get("genres"):
            merged = _join_token_set(
                _parse_token_set(result.get("genre")),
                _parse_token_set(release["genres"]),
            )
            if merged:
                result["genre"] = merged
        # other_tags: MB-only field, also merged.
        if release.get("tags"):
            merged = _join_token_set(
                _parse_token_set(result.get("other_tags")),
                _parse_token_set(release["tags"]),
            )
            if merged:
                result["other_tags"] = merged
        if not result.get("year") and release.get("year"):
            try:
                result["year"] = int(release["year"])
            except (ValueError, TypeError):
                pass

        # Cover art — check local/embedded first, then download
        if not result.get("cover_art_path"):
            cover_url = release.get("cover_url")
            if cover_url:
                cover = _find_or_download_cover(
                    file_path, cover_url, result["artist"], result["album"],
                    album_art_alongside, album_art_custom_path)
                if cover:
                    result["cover_art_path"] = cover

        # Stop early if nothing is missing anymore
        if not _metadata_incomplete(result):
            break

    # Mark anything still missing as resolved so it won't be re-queued
    if not result.get("cover_art_path"):
        print(f"[aria-player] ENHANCE_SONG: setting cover_art_path='not-found' (no art found after lookup) for {file_path}", flush=True)
        result["cover_art_path"] = "not-found"

    return result


# ── Targeted enhancement (called by the worker) ────────────────────

def _infer_title_from_filename(file_path: str, existing_title: str) -> str:
    """Best-effort title inference from filename when file/DB lack one.
    Only returns a value if the filename has a track-number prefix
    (i.e., looks organized)."""
    if existing_title and existing_title.strip():
        return ""
    p = Path(file_path)
    stem = p.stem
    m = _TRACK_RE.match(stem)
    if not m:
        return ""
    return _TRACK_RE.sub("", stem).strip()


def _infer_track_num_from_filename(file_path: str, existing_track_num) -> int | None:
    """Extract a track number from the filename prefix if present."""
    if existing_track_num and int(existing_track_num) > 0:
        return None
    p = Path(file_path)
    m = _TRACK_RE.match(p.stem)
    if not m:
        return None
    try:
        return int(m.group(1))
    except (ValueError, IndexError):
        return None


def enhance_song_targeted(file_path: str, db_row: dict,
                          missing_fields: list[str],
                          album_art_alongside: bool = False,
                          album_art_custom_path: str = "",
                          cached_mb_release=None,
                          cached_caa_cover=None,
                          cached_mb_mbid="",
                          cleaned_album="",
                          allow_song_fallback: bool = True) -> Dict[str, Any]:
    """Fill only the listed `missing_fields` for a song. Strategies per field:

      title          → filename inference (no external source returns it)
      track_num      → filename inference
      genre          → file-tag seed, then merged from cached MB release
      artist, album  → merged from cached MB release
      year           → merged from cached MB release
      cover_art_path → local files / embedded / CAA (uses cached MBID)
      bpm, key_signature → local audio analysis (librosa)
      other_tags     → merged from cached MB release

    When cached_mb_release is provided (by the
    worker's album-level cache), this function skips all network calls
    and simply merges the pre-fetched data. Freetext fallback
    (MusicBrainz) is used when neither album search returned anything AND
    the album name is generic/unidentifiable — these are gated behind
    allow_song_fallback (False in 'fast' scope for songs that have an
    album). Songs with no album always run the per-song fallback since
    there is no album-level data to fall back on.

    Returns a dict of filled values (may be partial). Empty dict means
    no progress was made. The caller writes the result with
    update_song_in_db.
    """
    import urllib.error as _urlerr

    filled: Dict[str, Any] = {}
    need = set(missing_fields or [])
    if not need:
        return filled

    artist = db_row.get("artist") or ""
    album = db_row.get("album") or ""

    # Compute cleaned_album if not provided (used for soundtrack detection)
    if not cleaned_album:
        _, cleaned_album = _clean_album_for_lookup(artist, album)

    # ── Title (filename only) ─────────────────────────────────────
    if "title" in need:
        t = _infer_title_from_filename(file_path, db_row.get("title", ""))
        if t:
            filled["title"] = t

    # ── Track number (filename only) ───────────────────────────────
    if "track_num" in need:
        tn = _infer_track_num_from_filename(file_path, db_row.get("track_num"))
        if tn is not None:
            filled["track_num"] = tn

    # ── Genre (file-tag seed) ──────────────────────────────────────
    if "genre" in need and file_path:
        from app.library import probe_file_tags
        file_meta_for_genre = probe_file_tags(file_path)
        file_genres = file_meta_for_genre.get("genre") if file_meta_for_genre else None
        if file_genres:
            existing = _parse_token_set(db_row.get("genre"))
            file_set = _parse_token_set(file_genres)
            seed = _join_token_set(existing, file_set)
            if seed:
                filled["genre"] = seed

    # If only local-only fields were missing, we're done.
    from app.library import _LOCAL_ONLY_FIELDS
    if not (need - _LOCAL_ONLY_FIELDS):
        return filled

    # ── Cover art (local/embedded/CAA) ─────────────────────────────
    if "cover_art_path" in need:
        p = Path(file_path) if file_path else None
        local = _check_local_art(p.parent) if p else None
        has_emb = _has_embedded_art(p) if p else False
        print(f"[aria-player] ENHANCE_TARGETED: cover_art_path in need, local={local}, has_embedded={has_emb} for {file_path}", flush=True)
        if local:
            filled["cover_art_path"] = local
        elif p and has_emb:
            filled["cover_art_path"] = "not-found"
        else:
            if cached_caa_cover:
                filled["cover_art_path"] = cached_caa_cover
            else:
                mbid = cached_mb_mbid or db_row.get("mbid") or ""
                if not mbid and artist and album:
                    from app.library import get_album_mbid as _gam
                    mbid = _gam(artist, album) or ""
                if mbid:
                    try:
                        cover = _lookup_cover_art_caa(
                            mbid, file_path, artist or "Unknown", album or "Unknown",
                            album_art_alongside, album_art_custom_path,
                        )
                    except (_urlerr.URLError, TimeoutError, ConnectionError) as e:
                        logger.debug("[Metadata] CAA network error: %s", e)
                        cover = None
                    if cover:
                        filled["cover_art_path"] = cover

    # ── Merge cached album data ────────────────────────────────────
    has_a_a = bool(artist and album)
    mb_needed = need - _LOCAL_ONLY_FIELDS - {"cover_art_path", "bpm", "key_signature"}
    album_search_made_progress = False

    if has_a_a and mb_needed:
        # Write the MBID back to the DB so future cover-only scans reuse it
        if cached_mb_mbid and not db_row.get("mbid"):
            filled["mbid"] = cached_mb_mbid

        # Apply cached MB release (pre-fetched per-album by the worker)
        if cached_mb_release:
            album_search_made_progress = True
            _fill_from_release(filled, cached_mb_release, mb_needed)

        # Freetext fallback: if the album search found nothing AND we
        # have a title, try MusicBrainz freetext. Skipped in 'fast' scope
        # for songs that already have an album (album-level data suffices).
        still = mb_needed - {k for k in filled if k in mb_needed}
        if allow_song_fallback and not album_search_made_progress and still:
            ft_title = db_row.get("title", "") or ""
            ft_title = ft_title.strip() or (filled.get("title") or "")
            if ft_title:
                lookup_artist, _ = _clean_album_for_lookup(artist, album)
                # MB freetext (for generic or soundtrack album names)
                is_generic = (cleaned_album or "").lower() in _GENERIC_ALBUM_NAMES
                is_soundtrack = _is_soundtrack_album(cleaned_album or "")
                if still and (is_generic or is_soundtrack) and ft_title:
                    try:
                        r2 = _lookup_mb_freetext(lookup_artist, ft_title)
                    except (_urlerr.URLError, TimeoutError, ConnectionError) as e:
                        logger.debug("[Metadata] MB freetext network error: %s", e)
                        r2 = None
                    if r2 and _artist_match_loose(lookup_artist, r2.get("artist", "")):
                        _fill_from_release(filled, r2, still)

        # ── Soundtrack per-track genre lookup ──────────────────────
        # For soundtrack albums, album-level genres may not match individual
        # tracks. Do a per-track freetext lookup for genres ONLY.
        is_soundtrack = _is_soundtrack_album(cleaned_album or "")
        if allow_song_fallback and is_soundtrack and "genre" in need and file_path:
            ft_title = db_row.get("title", "") or ""
            ft_title = ft_title.strip() or (filled.get("title") or "")
            if ft_title:
                lookup_artist, _ = _clean_album_for_lookup(artist, album)
                # Try MB freetext for per-track genres
                try:
                    r_ft = _lookup_mb_freetext(lookup_artist, ft_title)
                except (_urlerr.URLError, TimeoutError, ConnectionError) as e:
                    logger.debug("[Metadata] Soundtrack MB freetext error: %s", e)
                    r_ft = None
                if r_ft and _artist_match_loose(lookup_artist, r_ft.get("artist", "")):
                    # Only merge genres from per-track lookup, not other fields
                    if r_ft.get("genres"):
                        existing_genres = _parse_token_set(filled.get("genre"))
                        ft_genres = _parse_token_set(r_ft["genres"])
                        merged = _join_token_set(existing_genres, ft_genres)
                        if merged:
                            filled["genre"] = merged

    # ── Per-song fallback for songs with no album ─────────────────
    # No album to group against, so there is no album-level data at all.
    # Runs in both 'fast' and 'full' scopes.
    if allow_song_fallback and not has_a_a and mb_needed:
        ft_title = db_row.get("title", "") or ""
        ft_title = ft_title.strip() or (filled.get("title") or "")
        if ft_title and artist:
            lookup_artist, _ = _clean_album_for_lookup(artist, album)
            try:
                r_no_album = _lookup_mb_freetext(lookup_artist, ft_title)
            except (_urlerr.URLError, TimeoutError, ConnectionError) as e:
                logger.debug("[Metadata] no-album MB freetext error: %s", e)
                r_no_album = None
            if r_no_album and _artist_match_loose(lookup_artist, r_no_album.get("artist", "")):
                still = mb_needed - {k for k in filled if k in mb_needed}
                _fill_from_release(filled, r_no_album, still)

    # ── Local audio features (bpm/key) ─────────────────────────────
    if "bpm" in need or "key_signature" in need:
        try:
            from app.library import _detect_bpm, _detect_key
            p = Path(file_path) if file_path else None
            if p and p.is_file():
                if "bpm" in need:
                    b = _detect_bpm(p)
                    if b and b > 0:
                        filled["bpm"] = b
                if "key_signature" in need:
                    k = _detect_key(p)
                    if k:
                        filled["key_signature"] = k
        except Exception:
            pass

    return filled


def _find_or_download_cover(file_path: str, cover_url: str, artist: str, album: str,
                             alongside: bool, custom_dir: str = "") -> Optional[str]:
    """Find existing cover art or download it.

    Priority:
    1. Local art files (cover.jpg, folder.jpg etc) — already covered
    2. Embedded art in the audio file — already covered
    3. Download from the provided URL — only if neither local nor embedded exists
    """
    p = Path(file_path)

    # 1. Check for local art files first — if found, nothing to do
    local = _check_local_art(p.parent)
    if local:
        return local

    # 2. Check for embedded art — if present, the file already has art
    if _has_embedded_art(p):
        logger.debug("[Metadata] Embedded art found in %s", p.name)
        return None

    # 3. Neither local nor embedded — download
    return download_cover_art(cover_url, artist, album, alongside, str(p.parent), custom_dir)


def _has_embedded_art(file_path: Path) -> bool:
    """Check if the audio file has embedded cover art (via ffprobe streams)."""
    try:
        result = subprocess.run(
            [FFPROBE, "-v", "quiet", "-print_format", "json",
             "-show_streams", "-select_streams", "v", str(file_path)],
            capture_output=True, text=True, timeout=5,
        )
        if result.returncode == 0 and result.stdout:
            data = json.loads(result.stdout)
            streams = data.get("streams", [])
            for s in streams:
                if s.get("disposition", {}).get("attached_pic") == 1:
                    return True
                if s.get("codec_name") in ("mjpeg", "png"):
                    return True
    except Exception:
        pass
    return False


def _check_local_art(directory: Path) -> Optional[str]:
    """Check for cover.jpg / folder.jpg etc in the directory."""
    for name in ("cover.jpg", "cover.png", "folder.jpg", "folder.png",
                 "front.jpg", "front.png", "album.jpg", "album.png",
                 "AlbumArt.jpg", "AlbumArtSmall.jpg"):
        cand = directory / name
        if cand.is_file():
            return str(cand)
    return None


# ── Write metadata to files ─────────────────────────────────────────

def write_metadata_to_file(file_path: str, meta: Dict[str, Any], mode: str = "missing", cover_path: str = "") -> bool:
    """Write metadata tags and cover art to an audio file using ffmpeg.

    mode='missing': only write fields that are empty in the file.
    mode='all': overwrite all fields.

    Returns True on success.
    """
    p = Path(file_path)
    if not p.is_file():
        return False

    # Read current file metadata
    current_artist = ""
    current_album = ""
    current_title = ""
    current_genre = ""
    current_year = ""
    current_track = ""
    current_bpm = ""
    current_key = ""
    has_embedded = False
    try:
        result = subprocess.run(
            [FFPROBE, "-v", "quiet", "-print_format", "json",
             "-show_format", "-show_streams", str(file_path)],
            capture_output=True, text=True, timeout=5,
        )
        if result.returncode == 0 and result.stdout:
            data = json.loads(result.stdout)
            tags = data.get("format", {}).get("tags", {})
            current_artist = tags.get("artist", "")
            current_album = tags.get("album", "")
            current_title = tags.get("title", "")
            current_genre = tags.get("genre", "")
            current_year = tags.get("date", "")
            current_track = tags.get("track", "")
            # Case-insensitive lookup for bpm/initialkey (ffmpeg key names vary by format)
            for k, v in tags.items():
                kl = k.lower()
                if kl in ("bpm", "tbpm") and not current_bpm:
                    current_bpm = v
                elif kl in ("initialkey", "key", "tkey") and not current_key:
                    current_key = v
            for s in data.get("streams", []):
                if s.get("disposition", {}).get("attached_pic") == 1:
                    has_embedded = True
                    break
                if s.get("codec_name") in ("mjpeg", "png"):
                    has_embedded = True
                    break
    except Exception:
        pass

    # Resolve cover art path
    cover_file = None
    embed_cover = False
    print(f"[Metadata] write_metadata: file={p.name} cover_path={cover_path!r}")
    if cover_path and cover_path != "not-found" and cover_path != file_path:
        cover_file = Path(cover_path)
        exists = cover_file.is_file()
        print(f"[Metadata] write_metadata: cover_file={cover_path!r} exists={exists} has_embedded={has_embedded}")
        if exists:
            if mode == "missing" and has_embedded:
                print(f"[Metadata] Skipping cover art — already embedded: {p.name}")
            else:
                embed_cover = True
                print(f"[Metadata] Embedding cover art: {cover_path} → {p.name}")
    else:
        print(f"[Metadata] Skipping cover art — invalid path or matches file_path")

    # Build ffmpeg metadata arguments
    args = [FFMPEG, "-y", "-i", str(file_path)]
    if embed_cover:
        args.extend(["-i", str(cover_file)])

    def _add_tag(key, val, current):
        if not val:
            return
        if mode == "missing" and current:
            return
        args.extend(["-metadata", f"{key}={val}"])

    # cover_only: only embed the cover, do not touch any text metadata
    if mode != "cover_only":
        _add_tag("artist", meta.get("artist", ""), current_artist)
        _add_tag("album", meta.get("album", ""), current_album)
        _add_tag("title", meta.get("title", ""), current_title)
        _add_tag("genre", meta.get("genre", ""), current_genre)
        if meta.get("year"):
            _add_tag("date", str(meta["year"]), current_year)
        if meta.get("track_num"):
            tn = f"{meta['track_num']}"
            _add_tag("track", tn, current_track)
        bpm_val = meta.get("bpm")
        if bpm_val:
            _add_tag("bpm", str(bpm_val), current_bpm)
        key_val = meta.get("key_signature")
        if key_val:
            _add_tag("initialkey", str(key_val), current_key)
        # Write other_tags as metadata (key: value pairs only)
        other_tags = meta.get("other_tags", "")
        if other_tags:
            for key, value in parse_other_tags(other_tags):
                if key and value:
                    _add_tag(key, value, "")

    args.extend(["-map", "0:a", "-c", "copy"])
    if embed_cover:
        args.extend(["-map", "1:v", "-disposition:v:0", "attached_pic"])

    # Write to temp file, then replace
    tmp = p.parent / f".aria_tmp_{p.name}"
    args.append(str(tmp))
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=30)
        if result.returncode == 0 and tmp.is_file():
            os.replace(str(tmp), str(file_path))
            return True
        elif result.returncode != 0:
            print(f"[Metadata] ffmpeg failed for {file_path}: {result.stderr.strip()[:500]}")
            if tmp.is_file():
                try: tmp.unlink()
                except Exception: pass
        elif tmp.is_file():
            try: tmp.unlink()
            except Exception: pass
    except Exception as e:
        logger.warning("[Metadata] ffmpeg write failed for %s: %s", file_path, e)
        try:
            tmp.unlink()
        except Exception:
            pass
    return False


def batch_write_metadata(mode: str = "missing") -> str:
    """Write enhanced metadata to all songs that have been processed.

    Returns a summary JSON string: {"written": N, "skipped": N, "errors": N}
    """
    conn = _connect()
    written = 0
    skipped = 0
    errors = 0
    try:
        rows = conn.execute(
            "SELECT id, file_path, artist, album, title, genre, year, track_num, "
            "bpm, key_signature, cover_art_path, other_tags "
            "FROM songs WHERE artist != '' AND album != ''"
        ).fetchall()
        print(f"[Metadata] batch_write_metadata: {len(rows)} songs to process, mode={mode}")
        for r in rows:
            meta = {
                "artist": r["artist"], "album": r["album"],
                "title": r["title"], "genre": r["genre"],
                "year": r["year"], "track_num": r["track_num"],
                "bpm": r["bpm"], "key_signature": r["key_signature"] or "",
                "other_tags": r["other_tags"] or "",
            }
            cover = r["cover_art_path"] or ""
            try:
                ok = write_metadata_to_file(r["file_path"], meta, mode, cover)
                if ok:
                    written += 1
                else:
                    skipped += 1
            except Exception:
                errors += 1
    finally:
        conn.close()
    print(f"[Metadata] batch_write_metadata done: {written} written, {skipped} skipped, {errors} errors")
    return json.dumps({"written": written, "skipped": skipped, "errors": errors})


# ── Artist annotation & image ────────────────────────────────────────
# _ARTIST_BIO_CACHE_FILE / _ARTIST_IMG_DIR come from app.paths (imported above).


def _load_artist_bio_cache() -> dict:
    if _ARTIST_BIO_CACHE_FILE.exists():
        try:
            cache = json.loads(_ARTIST_BIO_CACHE_FILE.read_text(encoding="utf-8"))
        except Exception:
            return {}
        changed = False
        if isinstance(cache, dict):
            for entry in cache.values():
                if not isinstance(entry, dict):
                    continue
                old_path = entry.get("image_path", "")
                if not old_path:
                    continue
                new_path = _repair_artist_image_path(old_path)
                if new_path != old_path:
                    entry["image_path"] = new_path
                    changed = True
        if changed:
            _save_artist_bio_cache(cache)
        return cache
    return {}


def _save_artist_bio_cache(cache: dict) -> None:
    try:
        _ARTIST_BIO_CACHE_FILE.write_text(json.dumps(cache), encoding="utf-8")
    except Exception as e:
        logger.warning("[Metadata] Failed to save artist bio cache: %s", e)


def fetch_artist_data(artist_name: str, mbid: str = "") -> dict:
    """Fetch artist image and bio.
    Image chain: TheAudioDB → Wikipedia → album cover → user icon.
    Bio chain: Wikipedia → TheAudioDB fallback.
    Strips collaboration suffixes (/feat./&) before API calls.
    Downloads image to covers/artists/. Returns {image_path, bio, source}."""
    if not artist_name:
        return {"image_path": "", "bio": "", "source": ""}

    # Normalize: strip collaborations so "Jay-Z / Linkin Park" → "Jay-Z"
    from app.library import _normalize_artist_key as _nak
    normalized = _nak(artist_name).strip()
    key = normalized if normalized else artist_name.lower().strip()
    use_normalized = bool(normalized) and normalized != artist_name.lower().strip()

    cache = _load_artist_bio_cache()
    ck = f"artist_data|{key}"

    # Check cache — with 24h expiry for negative results
    _CACHE_TTL = 86400  # 24 hours
    if ck in cache and cache[ck] is not None:
        cached = cache[ck]
        if isinstance(cached, dict):
            if cached.get("image_path") or cached.get("bio"):
                return cached
            # Negative cache: re-fetch only if older than 24h
            if time.time() - cached.get("cached_at", 0) < _CACHE_TTL:
                return cached

    _ARTIST_IMG_DIR.mkdir(parents=True, exist_ok=True)

    image_path = ""
    bio = ""
    source = ""

    def _try_fetch(name: str) -> bool:
        """Try TheAudioDB + Wikipedia for a given name. Returns True if something found."""
        nonlocal image_path, bio, source

        # 1. TheAudioDB — primary image source, secondary bio
        _wait_for_source("mb", _RATE_LIMIT_MB)
        adb_url = f"https://www.theaudiodb.com/api/v1/json/123/search.php?s={urllib.parse.quote(name)}"
        # Try MBID lookup first if available
        if mbid:
            adb_url = f"https://www.theaudiodb.com/api/v1/json/123/artist-mb.php?i={mbid}"

        print(f"[ArtistImage] TheAudioDB: {adb_url}")
        try:
            req = urllib.request.Request(adb_url, headers={"User-Agent": USER_AGENT, "Connection": "close"})
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                artists = data.get("artists")
                if artists and len(artists) > 0:
                    a = artists[0]
                    img_url = a.get("strArtistThumb") or a.get("strArtistBanner") or ""
                    adb_bio = a.get("strBiographyEN") or ""
                    if not bio and adb_bio:
                        bio = adb_bio
                    if img_url and not image_path:
                        image_path = _download_artist_image(img_url, key, "audiodb")
                        source = "audiodb"
                        print(f"[ArtistImage] TheAudioDB success: {image_path}")
        except Exception as e:
            print(f"[ArtistImage] TheAudioDB failed: {e}")

        # 2. Wikipedia — primary bio source, image fallback
        time.sleep(0.5)
        wiki_url = "https://en.wikipedia.org/api/rest_v1/page/summary/" + urllib.parse.quote(name)
        print(f"[ArtistImage] Wikipedia: {wiki_url}")
        try:
            req = urllib.request.Request(wiki_url, headers={"User-Agent": USER_AGENT, "Connection": "close"})
            with urllib.request.urlopen(req, timeout=10) as resp:
                if resp.status != 200:
                    print(f"[ArtistImage] Wikipedia HTTP {resp.status}")
                    return bool(image_path) or bool(bio)
                wiki_data = json.loads(resp.read().decode("utf-8"))
                wiki_extract = wiki_data.get("extract", "")
                wiki_thumb = wiki_data.get("thumbnail", {}).get("source", "")
                if wiki_extract:
                    bio = wiki_extract
                if not image_path and wiki_thumb:
                    image_path = _download_artist_image(wiki_thumb, key, "wikipedia")
                    source = source or "wikipedia"
                    print(f"[ArtistImage] Wikipedia image: {image_path}")
                elif wiki_extract:
                    print(f"[ArtistImage] Wikipedia bio: {len(wiki_extract)} chars")
        except urllib.error.HTTPError as e:
            print(f"[ArtistImage] Wikipedia HTTP {e.code}: {e.reason}")
        except Exception as e:
            print(f"[ArtistImage] Wikipedia failed: {e}")

        return bool(image_path) or bool(bio)

    # Try normalized name first (e.g. "Jay-Z"), fall back to full name
    found = _try_fetch(normalized if use_normalized else artist_name)
    if not found and use_normalized:
        _try_fetch(artist_name)

    result = {"image_path": image_path, "bio": bio, "source": source, "cached_at": time.time()}
    cache[ck] = result
    _save_artist_bio_cache(cache)
    return result


def _download_artist_image(url: str, key: str, src: str) -> str:
    """Download artist image to covers/artists/. Returns local path or ''."""
    safe_key = "".join(c for c in key if c.isalnum() or c in ('_', '-')).strip()
    if not safe_key:
        safe_key = "unknown"
    dest = _ARTIST_IMG_DIR / f"{safe_key}_{src}.jpg"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Connection": "close"})
        with urllib.request.urlopen(req, timeout=15) as resp:
            ct = resp.headers.get("Content-Type", "")
            data = resp.read()
        if not _is_valid_image_bytes(data):
            print(f"[ArtistImage] rejected non-image response ({ct}) for {url}")
            return ""
        dest.write_bytes(data)
        return str(dest)
    except Exception as e:
        print(f"[ArtistImage] download failed for {url}: {e}")
        return ""


def save_artist_data(artist_name: str, image_url: str = "", bio: str = "") -> str:
    """Save custom artist image or bio to the cache. If image_url is a URL,
    downloads it to covers/artists/. Returns JSON {image_path, bio}."""
    from app.library import _normalize_artist_key as _nak
    key = _nak(artist_name).strip() or artist_name.lower().strip()

    cache = _load_artist_bio_cache()
    ck = f"artist_data|{key}"
    entry = cache.get(ck) or {}
    if not isinstance(entry, dict):
        entry = {}

    image_path = entry.get("image_path", "")
    old_path = image_path

    if image_url:
        _ARTIST_IMG_DIR.mkdir(parents=True, exist_ok=True)
        new_image_path = ""
        if image_url.startswith("http://") or image_url.startswith("https://"):
            new_image_path = _download_artist_image(image_url, key, f"custom_{int(time.time())}")
        else:
            # Local path — copy to artists dir with timestamp to bust cache
            src = Path(image_url)
            if src.is_file() and _is_valid_image_file(str(src)):
                safe_key = "".join(c for c in key if c.isalnum() or c in ('_', '-')).strip()
                if not safe_key:
                    safe_key = "unknown"
                dest = _ARTIST_IMG_DIR / f"{safe_key}_custom_{int(time.time())}.jpg"
                try:
                    dest.write_bytes(src.read_bytes())
                    new_image_path = str(dest)
                except Exception as e:
                    print(f"[ArtistImage] copy failed: {e}")
        if new_image_path:
            image_path = new_image_path
        elif old_path and not _is_valid_image_file(old_path):
            # The previous entry was itself invalid (e.g. an HTML page saved
            # as .jpg). Clear it instead of keeping a broken preview.
            image_path = ""

        # Delete the old image only after a valid replacement was saved.
        if new_image_path and old_path and old_path != new_image_path:
            try:
                Path(old_path).unlink()
            except Exception:
                pass

    if bio:
        entry["bio"] = bio
        entry["source"] = "custom"

    entry["image_path"] = image_path
    entry["cached_at"] = time.time()
    cache[ck] = entry
    _save_artist_bio_cache(cache)
    return json.dumps({"image_path": image_path, "bio": entry.get("bio", "")})
