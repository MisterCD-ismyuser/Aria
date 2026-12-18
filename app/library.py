"""Music library — SQLite-backed song metadata and ratings."""

import json
import logging
import math
import os
import sqlite3
import subprocess
import tempfile
import time
from datetime import datetime, timedelta
from pathlib import Path

# _parse_token_set is defined in app/metadata.py. It's a small pure
# function with no PyQt dependency, so it's safe to import at module
# level here. We use it for genre-set arithmetic in
# missing_metadata_fields.
from app.metadata import _parse_token_set

from app._binaries import resolve_bin, clean_env

FFMPEG = resolve_bin("ffmpeg", "FFMPEG_BIN")
FFPROBE = resolve_bin("ffprobe", "FFPROBE_BIN")

logger = logging.getLogger(__name__)

from app.paths import (
    DATA_DIR as _DB_DIR,
    DB_FILE as _DB_FILE,
    SMART_DJ_LOG as _SMART_DJ_LOG,
    PLAYLIST_COVERS_DIR as _PLAYLIST_COVERS_DIR,
    ARTIST_BIO_CACHE_FILE as _ARTIST_BIO_CACHE_FILE,
    repair_artist_image_path as _repair_artist_image_path,
)
from app.file_associations import AUDIO_EXTENSIONS
from app import USER_AGENT

# ── Every Noise at Once Genre Map ──────────────────────────────────
# Bundled MIT-licensed data from https://github.com/AyrtonB/EveryNoise-Watch
# ~5400 genres with x,y sonic coordinates (dense↔spiky, organic↔mechanical)
_GENRE_COORDS: dict[str, tuple[float, float]] = {}  # genre -> (x, y)
_GENRE_SIM_LOADED = False

def _get_genre_map_path() -> Path:
    return Path(__file__).parent / "genre_attrs.csv"

def _load_genre_map() -> None:
    global _GENRE_COORDS, _GENRE_SIM_LOADED
    if _GENRE_SIM_LOADED:
        return
    csv_path = _get_genre_map_path()
    if not csv_path.exists():
        logger.warning("[Library] genre_attrs.csv not found at %s", csv_path)
        _GENRE_SIM_LOADED = True
        return
    try:
        with open(csv_path, encoding="utf-8") as f:
            next(f)  # skip header
            for line in f:
                parts = line.strip().split(",")
                if len(parts) >= 3:
                    genre = parts[0].strip().lower()
                    try:
                        x = float(parts[1])
                        y = float(parts[2])
                        _GENRE_COORDS[genre] = (x, y)
                    except ValueError:
                        pass
        logger.info("[Library] Loaded %d genres from genre map", len(_GENRE_COORDS))
    except Exception as e:
        logger.warning("[Library] Failed to load genre map: %s", e)
    _GENRE_SIM_LOADED = True

def _find_similar_genres(genre: str, user_genres: set[str], k: int = 6) -> list[str]:
    """Find genres similar to `genre` that exist in `user_genres`.
    Uses Euclidean distance in the EveryNoise x,y sonic space (threshold ~1500).
    Returns up to k similar genres, sorted by distance (closest first)."""
    _load_genre_map()
    if not _GENRE_COORDS:
        return []
    genre_lower = genre.strip().lower()
    if genre_lower not in _GENRE_COORDS:
        return []
    gx, gy = _GENRE_COORDS[genre_lower]
    candidates = [g for g in user_genres if g.lower() != genre_lower and g.lower() in _GENRE_COORDS]
    if not candidates:
        return []
    scored = []
    for g in candidates:
        cx, cy = _GENRE_COORDS[g.lower()]
        dist = ((gx - cx) ** 2 + (gy - cy) ** 2) ** 0.5
        scored.append((dist, g))
    scored.sort()
    return [g for _, g in scored[:k]]

_SCHEMA = """
CREATE TABLE IF NOT EXISTS songs (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    title           TEXT NOT NULL DEFAULT '',
    artist          TEXT NOT NULL DEFAULT '',
    album           TEXT NOT NULL DEFAULT '',
    track_num       INTEGER,
    duration_ms     INTEGER NOT NULL DEFAULT 0,
    bpm             REAL,
    key_signature   TEXT,
    genre           TEXT NOT NULL DEFAULT '',
    year            INTEGER,
    cover_art_path  TEXT NOT NULL DEFAULT '',
    file_path       TEXT UNIQUE NOT NULL,
    file_name       TEXT NOT NULL DEFAULT '',
    format          TEXT NOT NULL DEFAULT '',
    rating          INTEGER NOT NULL DEFAULT 0,
    favorite        INTEGER NOT NULL DEFAULT 0,
    has_word_timings INTEGER NOT NULL DEFAULT 0,
    play_count      INTEGER NOT NULL DEFAULT 0,
    last_played     TEXT,
    date_added      TEXT NOT NULL DEFAULT (datetime('now')),
    mbid            TEXT NOT NULL DEFAULT '',
    other_tags      TEXT NOT NULL DEFAULT '',
    artist_inferred INTEGER NOT NULL DEFAULT 0,
    album_inferred  INTEGER NOT NULL DEFAULT 0,
    title_inferred  INTEGER NOT NULL DEFAULT 0,
    metadata_absent INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS play_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    song_id    INTEGER NOT NULL,
    played_at  TEXT NOT NULL,
    FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_play_events_song_time
    ON play_events(song_id, played_at);

CREATE INDEX IF NOT EXISTS idx_play_events_time
    ON play_events(played_at);

CREATE TABLE IF NOT EXISTS album_mbids (
    artist TEXT NOT NULL,
    album  TEXT NOT NULL,
    mbid   TEXT NOT NULL,
    PRIMARY KEY (artist, album)
);

CREATE TABLE IF NOT EXISTS artist_mbids (
    artist TEXT PRIMARY KEY,
    mbid   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lyrics (
    song_id    INTEGER PRIMARY KEY,
    content    TEXT NOT NULL DEFAULT '',
    source     TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (song_id) REFERENCES songs(id)
);

CREATE TABLE IF NOT EXISTS audiobooks (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    title         TEXT NOT NULL DEFAULT '',
    author        TEXT NOT NULL DEFAULT '',
    narrator      TEXT NOT NULL DEFAULT '',
    series        TEXT NOT NULL DEFAULT '',
    description   TEXT NOT NULL DEFAULT '',
    cover_art     TEXT NOT NULL DEFAULT '',
    folder_path   TEXT UNIQUE NOT NULL,
    duration_ms   INTEGER NOT NULL DEFAULT 0,
    book_number   REAL NOT NULL DEFAULT 0,
    wiki_description TEXT NOT NULL DEFAULT '',
    wiki_description_url TEXT NOT NULL DEFAULT '',
    last_played   TEXT,
    date_added    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audiobook_chapters (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    audiobook_id      INTEGER NOT NULL,
    chapter_num       INTEGER NOT NULL,
    title             TEXT NOT NULL DEFAULT '',
    file_path         TEXT NOT NULL,
    duration_ms       INTEGER NOT NULL DEFAULT 0,
    start_ms          INTEGER NOT NULL DEFAULT 0,
    has_transcription INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (audiobook_id) REFERENCES audiobooks(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS audiobook_transcriptions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    chapter_id INTEGER UNIQUE NOT NULL,
    content    TEXT NOT NULL DEFAULT '',
    source     TEXT NOT NULL DEFAULT 'asr',
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (chapter_id) REFERENCES audiobook_chapters(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS audiobook_bookmarks (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    audiobook_id  INTEGER NOT NULL,
    file_index    INTEGER NOT NULL DEFAULT 0,
    para_id       TEXT NOT NULL,
    name          TEXT NOT NULL DEFAULT '',
    notes         TEXT NOT NULL DEFAULT '',
    sort_order    INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (audiobook_id) REFERENCES audiobooks(id) ON DELETE CASCADE
);
"""

_MIGRATIONS = [
    "ALTER TABLE songs ADD COLUMN genre TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE songs ADD COLUMN year INTEGER",
    "ALTER TABLE songs ADD COLUMN cover_art_path TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE songs ADD COLUMN skip_count INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE songs ADD COLUMN mbid TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE songs ADD COLUMN other_tags TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE songs ADD COLUMN artist_inferred INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE songs ADD COLUMN album_inferred INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE songs ADD COLUMN title_inferred INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE songs ADD COLUMN metadata_absent INTEGER NOT NULL DEFAULT 0",
    "CREATE TABLE IF NOT EXISTS artist_mbids (artist TEXT PRIMARY KEY, mbid TEXT NOT NULL)",
    "ALTER TABLE enhancement_queue ADD COLUMN fetch_artist_images INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE songs ADD COLUMN exclude_from_smart_dj INTEGER NOT NULL DEFAULT 0",
    "CREATE TABLE IF NOT EXISTS lyrics (song_id INTEGER PRIMARY KEY, content TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT (datetime('now')), FOREIGN KEY (song_id) REFERENCES songs(id))",
    "ALTER TABLE audiobooks ADD COLUMN author_bio TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE audiobooks ADD COLUMN author_bio_url TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE audiobooks ADD COLUMN book_format TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE audiobooks ADD COLUMN series TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE audiobooks ADD COLUMN wiki_description TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE audiobooks ADD COLUMN wiki_description_url TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE audiobooks ADD COLUMN book_number REAL NOT NULL DEFAULT 0",
    "ALTER TABLE audiobooks ADD COLUMN book_path TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE audiobook_chapters ADD COLUMN mp3_path TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE audiobook_chapters ADD COLUMN page_start INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE audiobook_chapters ADD COLUMN page_end INTEGER NOT NULL DEFAULT 0",
    """CREATE TABLE IF NOT EXISTS audiobook_bookmarks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        audiobook_id INTEGER NOT NULL,
        file_index INTEGER NOT NULL DEFAULT 0,
        para_id TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (audiobook_id) REFERENCES audiobooks(id) ON DELETE CASCADE
    )""",
    "ALTER TABLE audiobook_bookmarks ADD COLUMN name TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE lyrics ADD COLUMN translated_content TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE lyrics ADD COLUMN translated_lang TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE lyrics ADD COLUMN translation_visible INTEGER NOT NULL DEFAULT -1",
    "ALTER TABLE lyrics ADD COLUMN content_local TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE lyrics ADD COLUMN content_online TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE lyrics ADD COLUMN local_format TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE lyrics ADD COLUMN online_format TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE lyrics ADD COLUMN last_source TEXT NOT NULL DEFAULT ''",
    """CREATE TABLE IF NOT EXISTS playlists (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL DEFAULT 'New Playlist',
        color TEXT NOT NULL DEFAULT '',
        cover_art_path TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )""",
    """CREATE TABLE IF NOT EXISTS playlist_songs (
        playlist_id INTEGER NOT NULL,
        song_id INTEGER NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        date_added TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (playlist_id, song_id),
        FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
        FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
    )""",
]

# Fields the scanner considers when checking whether a song is "complete."
# Anything in here that is empty in BOTH the file and the DB counts as missing.
_MISSING_FIELDS = (
    "title", "artist", "album", "track_num",
    "genre", "year", "bpm", "key_signature", "cover_art_path",
    "other_tags",
)

# Fields that no external source reliably returns at album-search level.
# If these are the only missing fields, the worker skips the network.
_LOCAL_ONLY_FIELDS = {"title", "track_num"}

# Minimum number of genre entries (combined file + DB) before a song is
# considered "expanded enough" and skipped from the genre re-fetch. Set
# to 2 because most albums have 2+ genres on at least one source, and
# the merge cost of running the lookup on songs with 1+ is amortized
# by the cached-MBID fast path.
GENRE_MIN_FOR_COMPLETE = 2


def is_empty(value) -> bool:
    """True if value is None, '', or 0. Zero is treated as missing for numerics."""
    if value is None:
        return True
    if isinstance(value, str):
        return not value.strip()
    if isinstance(value, (int, float)):
        return value == 0
    return False


def import_file_tags_to_db(song_id: int, file_path: str, db_row: dict,
                            check_bpm_key: bool = True,
                            include_other_tags: bool = False) -> list[str]:
    """Probe the file for embedded tags and write any fields to the DB that
    the DB currently lacks. Returns the list of fields that are STILL missing
    after importing (empty in both file and DB).

    Only writes a field if the file has a non-empty value AND the DB is empty
    (or has the default-zero value). This avoids overwriting user-edited data.
    Genre from file tags is written as-is (not merged) since it represents
    the authoritative file source, not an online enrichment.
    """
    file_meta = probe_file_tags(file_path) if file_path else {}
    if not file_meta:
        return list(_MISSING_FIELDS)

    # Fields we'll try to import from file tags (skip cover — that's local-only)
    _IMPORTABLE = [
        ("title", str),
        ("artist", str),
        ("album", str),
        ("genre", str),
        ("year", int),
        ("track_num", int),
        ("other_tags", str),
    ]

    conn = _connect()
    try:
        sets = []
        params = []
        for field, cast_fn in _IMPORTABLE:
            file_val = cast_fn(file_meta.get(field)) if file_meta.get(field) is not None else None
            if file_val is not None and not is_empty(file_val) and is_empty(db_row.get(field)):
                sets.append(f"{field}=?")
                params.append(file_val)
                # Clear inferred flag for fields we just confirmed from file tags
                inferred_field = f"{field}_inferred"
                if inferred_field in db_row and db_row.get(inferred_field):
                    sets.append(f"{inferred_field}=0")

        if sets:
            params.append(song_id)
            conn.execute(
                f"UPDATE songs SET {', '.join(sets)} WHERE id=?",
                params,
            )
            conn.commit()
    except Exception:
        pass
    finally:
        conn.close()

    # Re-probe to get remaining missing fields after import
    try:
        conn2 = _connect()
        refreshed = conn2.execute("SELECT * FROM songs WHERE id=?", (song_id,)).fetchone()
        conn2.close()
    except Exception:
        refreshed = None
    updated_row = dict(refreshed) if refreshed else db_row

    return missing_metadata_fields(file_path, updated_row,
                                   check_bpm_key=check_bpm_key,
                                   include_other_tags=include_other_tags,
                                   _skip_file_probe=True)


def _normalize_key(s: str) -> str:
    """Lowercase + strip for cache/lookup key comparisons."""
    return (s or "").strip().lower()


def probe_file_tags(file_path: str) -> dict:
    """ffprobe a file for its embedded tags. Returns the 9 fields, with None
    for anything the file doesn't carry. Cheap: no streams list, no cover scan."""
    out = {
        "title": None, "artist": None, "album": None,
        "track_num": None, "genre": None, "year": None,
        "bpm": None, "key_signature": None, "cover_art_path": None,
    }
    if not file_path:
        return out
    p = Path(file_path)
    if not p.is_file():
        return out
    try:
        result = subprocess.run(
            [
                FFPROBE, "-v", "quiet", "-print_format", "json",
                "-show_format", str(file_path),
            ],
            capture_output=True, text=True, timeout=5,
            env=clean_env(),
        )
        if result.returncode != 0 or not result.stdout:
            return out
        data = json.loads(result.stdout)
        fmt = data.get("format", {})

        # Format-level tags first
        tags = fmt.get("tags", {}) or {}
        out["title"]         = _tag(tags, "title")
        out["artist"]        = _tag(tags, "artist")
        out["album"]         = _tag(tags, "album")
        out["genre"]         = (_tag(tags, "genre") or "").replace(";", ",").replace("/", ",") or None
        date_val             = _tag(tags, "date")
        if date_val:
            try:
                y = int(str(date_val)[:4])
                if y > 0:
                    out["year"] = y
            except (ValueError, TypeError):
                pass
        bpm_val              = _tag(tags, "bpm") or _tag(tags, "tbpm")
        if bpm_val:
            try:
                b = float(bpm_val)
                if b > 0:
                    out["bpm"] = b
            except (ValueError, TypeError):
                pass
        key_val              = _tag(tags, "key") or _tag(tags, "initialkey") or _tag(tags, "tkey")
        if key_val:
            out["key_signature"] = key_val
        tn                   = _tag(tags, "track")
        if tn:
            try:
                t = int(tn.split("/")[0])
                if t > 0:
                    out["track_num"] = t
            except (ValueError, IndexError):
                pass

        # Fall back to first audio stream's tags if format tags are sparse
        if not out["title"] and not out["artist"]:
            for s in data.get("streams", []):
                if s.get("codec_type") == "audio" and s.get("tags"):
                    stags = s["tags"]
                    if not out["title"]:  out["title"]  = _tag(stags, "title")
                    if not out["artist"]: out["artist"] = _tag(stags, "artist")
                    if not out["album"]:  out["album"]  = _tag(stags, "album")
                    if not out["genre"]:
                        g = _tag(stags, "genre")
                        out["genre"] = (g or "").replace(";", ",").replace("/", ",") or None
                    if not out["year"]:
                        dv = _tag(stags, "date")
                        if dv:
                            try:
                                y = int(str(dv)[:4])
                                if y > 0: out["year"] = y
                            except (ValueError, TypeError):
                                pass
                    if not out["bpm"]:
                        bv = _tag(stags, "bpm") or _tag(stags, "tbpm")
                        if bv:
                            try:
                                b = float(bv)
                                if b > 0: out["bpm"] = b
                            except (ValueError, TypeError):
                                pass
                    if not out["key_signature"]:
                        kv = _tag(stags, "key") or _tag(stags, "initialkey") or _tag(stags, "tkey")
                        if kv: out["key_signature"] = kv
                    if not out["track_num"]:
                        tnv = _tag(stags, "track")
                        if tnv:
                            try:
                                t = int(tnv.split("/")[0])
                                if t > 0: out["track_num"] = t
                            except (ValueError, IndexError):
                                pass
                    break

        # Capture remaining tags as other_tags (skip mapped fields)
        _MAPPED_TAGS = {
            "title", "artist", "album", "genre", "date",
            "track", "disc", "bpm", "tbpm", "key", "initialkey", "tkey",
            "album_artist", "composer", "conductor", "copyright",
            "isrc", "lyrics", "lyrics-xxx", "tlen", "tsrc",
            "encoder", "encoded_by", "media_type",
        }
        other = []
        for k, v in tags.items():
            if k.lower() not in _MAPPED_TAGS and v and str(v).strip():
                other.append(f"{k}: {v}")
        if other:
            out["other_tags"] = ", ".join(other)

    except Exception as e:
        logger.debug("[Library] probe_file_tags failed for %s: %s", file_path, e)
    return out


def merge_file_genres_to_db(song_id: int, file_path: str) -> bool:
    """Read genre from file tags, union with DB genre, write back.
    Returns True if any new genres were added."""
    try:
        file_meta = probe_file_tags(file_path)
        raw_genre = file_meta.get("genre", "")
        file_genres = set(t.strip() for t in raw_genre.replace(";", ",").replace("/", ",").split(",") if t.strip())
        if not file_genres:
            return False
        conn = _connect()
        try:
            row = conn.execute("SELECT genre FROM songs WHERE id = ?", (song_id,)).fetchone()
            db_raw = (row["genre"] if row else "") or ""
            db_genres = set(t.strip() for t in db_raw.replace(";", ",").replace("/", ",").split(",") if t.strip())
            merged = sorted(db_genres | file_genres)
            if merged == sorted(db_genres):
                return False
            conn.execute("UPDATE songs SET genre = ? WHERE id = ?", (",".join(merged), song_id))
            conn.commit()
            return True
        finally:
            conn.close()
    except Exception:
        return False


def detect_features_for_song(song_id: int, file_path: str) -> bool:
    """Detect BPM and key for a single song. Writes results to DB.
    Returns True if any feature was detected."""
    try:
        p = Path(file_path)
        updated = False
        conn = _connect()
        try:
            row = conn.execute("SELECT bpm, key_signature FROM songs WHERE id = ?", (song_id,)).fetchone()
            need_bpm = not row or not row["bpm"]
            need_key = not row or not row["key_signature"]

            if need_bpm:
                bpm = _detect_bpm(p)
                if bpm and bpm > 0:
                    conn.execute("UPDATE songs SET bpm = ? WHERE id = ?", (bpm, song_id))
                    updated = True

            if need_key:
                key = _detect_key(p)
                if key:
                    conn.execute("UPDATE songs SET key_signature = ? WHERE id = ?", (key, song_id))
                    updated = True

            if updated:
                conn.commit()
        finally:
            conn.close()
        return updated
    except Exception:
        return False


def missing_metadata_fields(file_path: str | None, db_row: dict,
                            check_bpm_key: bool = True,
                            include_other_tags: bool = False,
                            _skip_file_probe: bool = False) -> list[str]:
    """Return the list of fields that are missing from BOTH the file's embedded
    tags AND the DB row. A field is missing only if both sources lack it.
    Numerics: 0 counts as missing. Strings: '' / whitespace counts as missing.

    Field rules:
      - bpm / key_signature: skipped entirely if check_bpm_key is False.
      - genre: re-fetched if the union of file + DB tags has fewer than
        GENRE_MIN_FOR_COMPLETE entries. The merge is idempotent so
        re-running on a complete set is wasteful. "Grab all tags and
        combine" — both file and DB contribute regardless of source.
      - other_tags: included in the output only when include_other_tags
        is True (Force Scan mode). Ignored otherwise (Intelligent Scan
        treats other_tags as informational only and never triggers a
        re-queue based on it).
      - All other fields: included only if both file and DB are empty.

    If file_path is None or the file does not exist, only the DB row is used.
    """
    file_meta = {} if _skip_file_probe else (probe_file_tags(file_path) if file_path else {})
    out = []
    for f in _MISSING_FIELDS:
        if f in ("bpm", "key_signature") and not check_bpm_key:
            continue
        if f == "genre":
            # Re-fetch if the DB has fewer than GENRE_MIN_FOR_COMPLETE
            # genre entries. The file's tags are NOT used as a gating
            # signal here — they only get merged in once the song is
            # already queued for genre (see enhance_song_targeted's
            # file-tag seed step). Gating on the DB keeps the rule
            # simple: "the DB is the source of truth for what the user
            # sees, and if it has fewer than 2 tags we go fetch more."
            db_set = _parse_token_set(db_row.get("genre"))
            if len(db_set) < GENRE_MIN_FOR_COMPLETE:
                out.append("genre")
            continue
        if f == "other_tags":
            # other_tags is informational only. Intelligent Scan never
            # triggers a re-queue based on it; only Force Scan does.
            if include_other_tags and is_empty(file_meta.get(f)) and is_empty(db_row.get(f)):
                out.append("other_tags")
            continue
        if is_empty(file_meta.get(f)) and is_empty(db_row.get(f)):
            out.append(f)
    return out


def count_songs_needing_online_lookup(check_bpm_key: bool, skip_absent: bool = False) -> int:
    """Number of songs with at least one missing field that requires an
    external lookup. Excludes track_num (filename-only) but includes every
    other missing-field case. SQL-only, no per-file ffprobe."""
    conn = _connect()
    try:
        clauses = [
            "(artist IS NULL OR TRIM(artist) = '')",
            "(album IS NULL OR TRIM(album) = '')",
            "(genre IS NULL OR TRIM(genre) = '')",
            "(year IS NULL OR year = 0)",
            "(cover_art_path IS NULL OR TRIM(cover_art_path) = '' "
            "OR cover_art_path = 'not-found')",
        ]
        params: list = []
        if check_bpm_key:
            clauses.append("(bpm IS NULL OR bpm = 0)")
            clauses.append("(key_signature IS NULL OR TRIM(key_signature) = '')")
        where = " OR ".join(clauses)
        if skip_absent:
            where = f"({where}) AND (metadata_absent IS NULL OR metadata_absent = 0)"
        row = conn.execute(f"SELECT COUNT(*) FROM songs WHERE {where}").fetchone()
        return int(row[0]) if row else 0
    finally:
        conn.close()


def count_missing_by_field(skip_absent: bool = False) -> dict:
    """Return a dict of field names to the number of songs missing that field.
    Only includes fields relevant to Online Lookup (excludes bpm/key/track_num)."""
    conn = _connect()
    try:
        extra = ""
        if skip_absent:
            extra = " AND (metadata_absent IS NULL OR metadata_absent = 0)"
        fields = {
            "artist": "(artist IS NULL OR TRIM(artist) = '')",
            "album": "(album IS NULL OR TRIM(album) = '')",
            "genre": "(genre IS NULL OR TRIM(genre) = '')",
            "year": "(year IS NULL OR year = 0)",
            "cover art": "(cover_art_path IS NULL OR TRIM(cover_art_path) = '' OR cover_art_path = 'not-found')",
        }
        result = {}
        for name, clause in fields.items():
            row = conn.execute(f"SELECT COUNT(*) FROM songs WHERE {clause}{extra}").fetchone()
            result[name] = int(row[0]) if row else 0
        return result
    finally:
        conn.close()


def count_absent_metadata_songs() -> int:
    """Count songs where metadata_absent = 1 AND at least one online field
    is still empty. Used for the 'Skip N songs' label in settings."""
    conn = _connect()
    try:
        clauses = [
            "(artist IS NULL OR TRIM(artist) = '')",
            "(album IS NULL OR TRIM(album) = '')",
            "(genre IS NULL OR TRIM(genre) = '')",
            "(year IS NULL OR year = 0)",
            "(cover_art_path IS NULL OR TRIM(cover_art_path) = '' "
            "OR cover_art_path = 'not-found')",
        ]
        where = " OR ".join(clauses)
        row = conn.execute(
            f"SELECT COUNT(*) FROM songs WHERE metadata_absent = 1 AND ({where})"
        ).fetchone()
        return int(row[0]) if row else 0
    finally:
        conn.close()


# ── Album MBID cache ────────────────────────────────────────────────

def get_album_mbid(artist: str, album: str) -> str:
    """Return cached MBID for (artist, album). Comparison is case- and
    whitespace-insensitive: 'Pink Floyd' and 'pink floyd ' both match the
    same row. Storage keeps its original case for display.
    Empty string if not cached."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT artist, album, mbid FROM album_mbids"
        ).fetchall()
    finally:
        conn.close()
    target_a = (artist or "").strip().lower()
    target_b = (album or "").strip().lower()
    for row in rows:
        if ((row["artist"] or "").strip().lower() == target_a
                and (row["album"] or "").strip().lower() == target_b):
            return row["mbid"] or ""
    return ""


def set_album_mbid(artist: str, album: str, mbid: str) -> None:
    """Insert or update the cached MBID for an (artist, album) pair."""
    if not artist or not album or not mbid:
        return
    conn = _connect()
    try:
        conn.execute(
            """INSERT INTO album_mbids (artist, album, mbid) VALUES (?, ?, ?)
               ON CONFLICT(artist, album) DO UPDATE SET mbid = excluded.mbid""",
            (artist, album, mbid),
        )
        conn.commit()
    finally:
        conn.close()


# ── Missing-file sweep ───────────────────────────────────────────────

def purge_missing_files() -> dict:
    """Walk the library and DELETE any rows whose file_path no longer exists
    on disk. Returns {purged: N, scanned: N}. Intended to run on a timer
    or once at app startup. Independent of Intelligent Scan."""
    purged = 0
    scanned = 0
    conn = _connect()
    try:
        rows = conn.execute("SELECT id, file_path FROM songs").fetchall()
        scanned = len(rows)
        to_delete = []
        for row in rows:
            fp = row["file_path"]
            if not fp or not Path(fp).is_file():
                to_delete.append(row["id"])
        if to_delete:
            _purge_song_deps(conn, to_delete)
            placeholders = ",".join("?" for _ in to_delete)
            cur = conn.execute(
                f"DELETE FROM songs WHERE id IN ({placeholders})", to_delete
            )
            purged = cur.rowcount
            _vacuum_mbids(conn)
            conn.commit()
    finally:
        conn.close()
    if purged:
        logger.info("[Library] purge_missing_files: removed %d stale rows (scanned %d)",
                    purged, scanned)
    return {"purged": purged, "scanned": scanned}


def _connect():
    """Open (or create) the library database."""
    _DB_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(_DB_FILE))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_db():
    """Create tables if they don't exist."""
    conn = _connect()
    try:
        conn.executescript(_SCHEMA)
        # Run migrations for existing databases
        for m in _MIGRATIONS:
            try:
                conn.execute(m)
            except sqlite3.OperationalError:
                pass  # Column already exists

        # Backfill the two lyric cache slots from the legacy single `content`
        # column (local/empty sources → content_local, online → content_online).
        try:
            conn.execute(
                "UPDATE lyrics SET content_local = content "
                "WHERE content_local = '' AND content != '' AND (source = 'local' OR source = '')"
            )
            conn.execute(
                "UPDATE lyrics SET content_online = content "
                "WHERE content_online = '' AND content != '' AND source = 'online'"
            )
            conn.commit()
        except Exception as e:
            logger.debug("[Library] lyrics cache backfill: %s", e)

        # Fix audiobook_chapters UNIQUE constraint on file_path
        # (needed for M4B files with multiple chapters from same file)
        try:
            info = conn.execute("PRAGMA table_info(audiobook_chapters)").fetchall()
            has_unique = any(row["pk"] == 0 and row["notnull"] == 1
                           and "UNIQUE" in str(row) for row in info)
            # Check if file_path has UNIQUE constraint by trying to insert duplicate
            test = conn.execute(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name='audiobook_chapters'"
            ).fetchone()
            if test and "UNIQUE" in test["sql"]:
                # Recreate without UNIQUE on file_path
                conn.execute("CREATE TABLE audiobook_chapters_new (id INTEGER PRIMARY KEY AUTOINCREMENT, audiobook_id INTEGER NOT NULL, chapter_num INTEGER NOT NULL, title TEXT NOT NULL DEFAULT '', file_path TEXT NOT NULL, duration_ms INTEGER NOT NULL DEFAULT 0, start_ms INTEGER NOT NULL DEFAULT 0, has_transcription INTEGER NOT NULL DEFAULT 0, FOREIGN KEY (audiobook_id) REFERENCES audiobooks(id) ON DELETE CASCADE)")
                conn.execute("INSERT INTO audiobook_chapters_new SELECT id, audiobook_id, chapter_num, title, file_path, duration_ms, start_ms, has_transcription FROM audiobook_chapters")
                conn.execute("DROP TABLE audiobook_chapters")
                conn.execute("ALTER TABLE audiobook_chapters_new RENAME TO audiobook_chapters")
                logger.info("[Library] Recreated audiobook_chapters without UNIQUE on file_path")
        except Exception as e:
            logger.debug("[Library] audiobook_chapters migration check: %s", e)

        conn.commit()
        logger.info("[Library] Database initialized at %s", _DB_FILE)
    finally:
        conn.close()
    # Also init the metadata enhancement queue table
    from app.metadata import init_enhancement_queue
    init_enhancement_queue()


def _row_to_dict(row):
    """Convert a sqlite3.Row to a plain dict."""
    return dict(row)


def _with_cover_versions(items, path_key="cover_art_path", version_key="cover_art_version"):
    """Attach a stable per-file cache version (mtime) to card cover paths.

    Keeping the value stable until the file actually changes lets card URLs
    stay cacheable across renders and launches while still refreshing
    immediately when a cover is replaced.
    """
    seen: dict[str, int] = {}
    for item in items or []:
        path = str(item.get(path_key) or "")
        if not path or path == "not-found":
            continue
        version = seen.get(path)
        if version is None:
            try:
                version = int(os.path.getmtime(path))
            except OSError:
                version = 0
            seen[path] = version
        if version:
            item[version_key] = version
    return items


# ── CRUD Operations ──

def insert_song(song: dict) -> int:
    """Insert a song and return its id. Skips if file_path already exists.
    Accepts optional *_inferred flags: artist_inferred, album_inferred,
    title_inferred (each 0 or 1). These mark which fields were guessed from
    folder structure during import and may be safely overwritten later."""
    conn = _connect()
    try:
        print(f"[aria-player] INSERT_SONG: cover_art_path='{song.get('cover_art_path', '')}' for {song.get('file_path', '')}", flush=True)
        cur = conn.execute(
            """INSERT OR IGNORE INTO songs
               (title, artist, album, track_num, duration_ms, bpm, key_signature,
                genre, year, cover_art_path, other_tags,
                file_path, file_name, format, rating, favorite, has_word_timings,
                play_count, last_played, date_added,
                artist_inferred, album_inferred, title_inferred)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                song.get("title", ""),
                song.get("artist", ""),
                song.get("album", ""),
                song.get("track_num"),
                song.get("duration_ms", 0),
                song.get("bpm"),
                song.get("key_signature"),
                song.get("genre", ""),
                song.get("year"),
                song.get("cover_art_path", ""),
                song.get("other_tags", ""),
                song["file_path"],
                song.get("file_name", ""),
                song.get("format", ""),
                song.get("rating", 0),
                song.get("favorite", 0),
                song.get("has_word_timings", 0),
                song.get("play_count", 0),
                song.get("last_played"),
                song.get("date_added") or datetime.now().isoformat(),
                int(song.get("artist_inferred", 0)),
                int(song.get("album_inferred", 0)),
                int(song.get("title_inferred", 0)),
            ),
        )
        conn.commit()
        return cur.lastrowid
    finally:
        conn.close()


def get_song(song_id: int) -> dict | None:
    """Get a single song by id."""
    conn = _connect()
    try:
        row = conn.execute("SELECT * FROM songs WHERE id = ?", (song_id,)).fetchone()
        return _row_to_dict(row) if row else None
    finally:
        conn.close()


def get_song_by_path(file_path: str) -> dict | None:
    """Get a single song by file path."""
    conn = _connect()
    try:
        row = conn.execute("SELECT * FROM songs WHERE file_path = ?", (file_path,)).fetchone()
        return _row_to_dict(row) if row else None
    finally:
        conn.close()


def get_all_songs() -> list[dict]:
    """Return all songs ordered by artist, album, track_num."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT * FROM songs ORDER BY artist COLLATE NOCASE, album COLLATE NOCASE, track_num, title COLLATE NOCASE"
        ).fetchall()
        return [_row_to_dict(r) for r in rows]
    finally:
        conn.close()


def search_songs(query: str) -> list[dict]:
    """Search songs by title, artist, or album (case-insensitive)."""
    conn = _connect()
    try:
        like = f"%{query}%"
        rows = conn.execute(
            """SELECT * FROM songs
               WHERE title LIKE ? OR artist LIKE ? OR album LIKE ?
               ORDER BY artist COLLATE NOCASE, album COLLATE NOCASE, track_num""",
            (like, like, like),
        ).fetchall()
        return [_row_to_dict(r) for r in rows]
    finally:
        conn.close()


def get_random_song_path() -> str:
    """Return the file path of a random song from the library ('' if empty)."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT file_path FROM songs WHERE file_path IS NOT NULL "
            "ORDER BY RANDOM() LIMIT 1"
        ).fetchone()
        return row[0] if row else ""
    except Exception:
        return ""
    finally:
        conn.close()


def _normalize_tag_string(s: str | None) -> str:
    """Normalize a user-edited tag string for consistent storage.
    Replaces common non-comma delimiters ( ; / \\ : ) with commas,
    splits into tokens, trims whitespace, discards empties, and
    joins with a comma+space. Preserves case — _parse_token_set()
    handles case-insensitive comparison downstream."""
    if not s:
        return ""
    s = str(s).replace(";", ",").replace("/", ",").replace("\\", ",").replace(":", ",")
    tokens = [t.strip() for t in s.split(",") if t.strip()]
    return ", ".join(tokens)


def update_song(song_id: int, **fields) -> bool:
    """Update specific fields of a song. Returns True if a row was updated.
    When metadata fields (artist, album, title) are manually edited, their
    corresponding *_inferred flags are cleared so they won't be overwritten
    by automated enhancement."""
    if not fields:
        return False
    if "genre" in fields:
        fields["genre"] = _normalize_tag_string(fields["genre"])
    if "other_tags" in fields:
        # Don't destroy key:value format — only clean up whitespace and delimiters
        ot = str(fields["other_tags"] or "")
        tokens = [t.strip() for t in ot.replace(";", ",").replace("/", ",").replace("\\", ",") if t.strip()]
        fields["other_tags"] = ", ".join(tokens)
    allowed = {
        "title", "artist", "album", "track_num", "duration_ms", "bpm",
        "key_signature", "file_path", "file_name", "format", "rating",
        "favorite", "has_word_timings", "play_count", "last_played",
        "genre", "year", "cover_art_path", "other_tags",
    }
    filtered = {k: v for k, v in fields.items() if k in allowed}
    inferred_map = {
        "artist": "artist_inferred",
        "album": "album_inferred",
        "title": "title_inferred",
    }
    for meta_field, inferred_field in inferred_map.items():
        if meta_field in fields:
            filtered[inferred_field] = 0
    if not filtered:
        return False
    set_clause = ", ".join(f"{k} = ?" for k in filtered)
    values = list(filtered.values()) + [song_id]
    conn = _connect()
    try:
        cur = conn.execute(f"UPDATE songs SET {set_clause} WHERE id = ?", values)
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def delete_song(song_id: int) -> bool:
    """Delete a song by id. Returns True if a row was deleted."""
    conn = _connect()
    try:
        _purge_song_deps(conn, [song_id])
        cur = conn.execute("DELETE FROM songs WHERE id = ?", (song_id,))
        _vacuum_mbids(conn)
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def delete_song_by_path(file_path: str) -> bool:
    """Delete a song by file path."""
    conn = _connect()
    try:
        row = conn.execute("SELECT id FROM songs WHERE file_path = ?", (file_path,)).fetchone()
        if row:
            _purge_song_deps(conn, [row["id"]])
        cur = conn.execute("DELETE FROM songs WHERE file_path = ?", (file_path,))
        _vacuum_mbids(conn)
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def record_play(song_id: int, played_at: str | None = None):
    """Record a play event and update the song's cumulative counters."""
    when = played_at or datetime.now().isoformat()
    conn = _connect()
    try:
        conn.execute(
            "INSERT INTO play_events (song_id, played_at) VALUES (?, ?)",
            (song_id, when),
        )
        conn.execute(
            """UPDATE songs
               SET play_count = play_count + 1,
                   last_played = ?
               WHERE id = ?""",
            (when, song_id),
        )
        conn.commit()
    finally:
        conn.close()


def set_rating(song_id: int, rating: int):
    """Set song rating (0=unrated, 1=thumbs down, 2=thumbs up)."""
    conn = _connect()
    try:
        conn.execute("UPDATE songs SET rating = ? WHERE id = ?", (rating, song_id))
        conn.commit()
    finally:
        conn.close()


def get_lyrics(song_id: int, source: str = 'local') -> tuple:
    """Get cached lyrics content and format for a song (local or online cache slot).
    Returns (content, format)."""
    col = 'content_local' if source != 'online' else 'content_online'
    fmt_col = 'local_format' if source != 'online' else 'online_format'
    conn = _connect()
    try:
        row = conn.execute(f"SELECT {col}, {fmt_col} FROM lyrics WHERE song_id = ?", (song_id,)).fetchone()
        if row:
            return (row[col] or '', row[fmt_col] or '')
        return ('', '')
    finally:
        conn.close()


def update_lyrics(song_id: int, content: str, source: str = 'local', fmt: str = '') -> None:
    """Save lyrics to the local or online cache slot. Keeps a single row per
    song, preserving the other slot and any translation data."""
    col = 'content_local' if source != 'online' else 'content_online'
    fmt_col = 'local_format' if source != 'online' else 'online_format'
    conn = _connect()
    try:
        conn.execute("INSERT OR IGNORE INTO lyrics (song_id) VALUES (?)", (song_id,))
        conn.execute(
            f"UPDATE lyrics SET {col} = ?, {fmt_col} = ?, updated_at = datetime('now') WHERE song_id = ?",
            (content, fmt, song_id),
        )
        conn.commit()
    finally:
        conn.close()


def get_last_source(song_id: int) -> str:
    """Get the user's last-selected lyrics source key for a song."""
    conn = _connect()
    try:
        row = conn.execute("SELECT last_source FROM lyrics WHERE song_id = ?", (song_id,)).fetchone()
        return row['last_source'] if row else ''
    finally:
        conn.close()


def set_last_source(song_id: int, key: str) -> None:
    """Save the user's last-selected lyrics source key for a song."""
    conn = _connect()
    try:
        conn.execute("INSERT OR IGNORE INTO lyrics (song_id) VALUES (?)", (song_id,))
        conn.execute("UPDATE lyrics SET last_source = ? WHERE song_id = ?", (key, song_id))
        conn.commit()
    finally:
        conn.close()


def clear_lyrics_cache(song_id: int, source: str = "online") -> bool:
    """Clear one cached lyrics slot and the saved source choice for a song.

    source='online' clears only the online lookup cache; source='local'
    clears the local cache. Sidecar files are never touched.
    """
    col = "content_online" if source == "online" else "content_local"
    fmt_col = "online_format" if source == "online" else "local_format"
    conn = _connect()
    try:
        cur = conn.execute(
            f"UPDATE lyrics SET {col} = '', {fmt_col} = '', last_source = '' "
            "WHERE song_id = ?",
            (song_id,),
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def get_lyrics_translation(song_id: int) -> str:
    """Return the cached line-aligned lyrics translation for a song, or ''."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT translated_content FROM lyrics WHERE song_id = ?",
            (song_id,),
        ).fetchone()
        if row and row["translated_content"]:
            return row["translated_content"]
        return ""
    finally:
        conn.close()


def save_lyrics_translation(song_id: int, content: str) -> None:
    """Cache the line-aligned lyrics translation for a song."""
    conn = _connect()
    try:
        conn.execute(
            "UPDATE lyrics SET translated_content = ? WHERE song_id = ?",
            (content, song_id),
        )
        conn.commit()
    finally:
        conn.close()


def clear_lyrics_translation(song_id: int) -> bool:
    """Remove the cached translation for a song. Returns True if one existed."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT translated_content FROM lyrics WHERE song_id = ?",
            (song_id,),
        ).fetchone()
        existed = bool(row and row["translated_content"])
        conn.execute(
            "UPDATE lyrics SET translated_content = '', translated_lang = '' WHERE song_id = ?",
            (song_id,),
        )
        conn.commit()
        return existed
    finally:
        conn.close()


def get_lyrics_translation_visible(song_id: int) -> int:
    """Return the per-song "show translation" flag: -1 unset, 0 off, 1 on."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT translation_visible FROM lyrics WHERE song_id = ?",
            (song_id,),
        ).fetchone()
        return int(row["translation_visible"]) if row else -1
    finally:
        conn.close()


def set_lyrics_translation_visible(song_id: int, visible: int) -> None:
    """Store the per-song "show translation" flag (1 = on, 0 = off)."""
    conn = _connect()
    try:
        conn.execute(
            "INSERT INTO lyrics (song_id, translation_visible) VALUES (?, ?) "
            "ON CONFLICT(song_id) DO UPDATE SET translation_visible = excluded.translation_visible",
            (song_id, int(visible)),
        )
        conn.commit()
    finally:
        conn.close()


def set_all_lyrics_translation_visible(visible: int) -> int:
    """Apply the "show translation" flag to every song (1 = on, 0 = off).
    Returns the number of rows updated."""
    conn = _connect()
    try:
        cur = conn.execute("UPDATE lyrics SET translation_visible = ?", (int(visible),))
        conn.commit()
        return cur.rowcount or 0
    finally:
        conn.close()



_translation_exts = ('.lrc', '.srt', '.vtt', '.ttml', '.txt',
                     '.srv1', '.srv2', '.srv3', '.lyricsfile', '.audacity')


def find_translation_for_audio(audio_path: str) -> str:
    """Look for a translation sidecar next to the audio: <stem>-trans.<ext>."""
    p = Path(audio_path)
    if not p.is_file():
        return ""
    base = p.stem
    for ext in _translation_exts:
        candidate = p.parent / f"{base}-trans{ext}"
        if candidate.is_file():
            return str(candidate)
    return ""


def write_translation_sidecar(path: str, content: str) -> None:
    """Write the translation sidecar file (content already in the target format)."""
    p = Path(path)
    if p.parent.is_dir():
        p.write_text(content, encoding="utf-8")


def delete_translation_sidecar(audio_path: str) -> bool:
    """Delete the translation sidecar next to an audio file, if present.
    Returns True if a file was removed."""
    path = find_translation_for_audio(audio_path)
    if not path:
        return False
    try:
        Path(path).unlink(missing_ok=True)
        return True
    except Exception:
        return False


_LYRICS_SIDECAR_EXTS = (
    '.ttml', '.lrc', '.srt', '.vtt', '.txt', '.lyricsfile',
    '.srv1', '.srv2', '.srv3', '.audacity', '.json',
)
_LYRICS_EXPORT_EXTS = {
    'lrc': 'lrc', 'srt': 'srt', 'vtt': 'vtt', 'ttml': 'ttml',
    'json': 'json', 'srv1': 'srv1', 'srv2': 'srv2', 'srv3': 'srv3',
    'lyricsfile': 'lyricsfile', 'txt': 'txt', 'audacity': 'txt',
}


def _looks_like_timed_lyrics(content: str) -> bool:
    """True when content looks like timestamped lyrics (LRC/SRT/VTT/TTML/JSON)."""
    if not content:
        return False
    head = content[:500].lstrip()
    return bool(
        '[' in head or '-->' in head
        or head.startswith(('<tt', '<?xml', '{'))
    )


def _lyrics_export_ext(fmt: str, content: str) -> str:
    """Pick a sidecar extension for cached online lyrics."""
    fmt = (fmt or '').strip().lower()
    fmt = {
        'lrc_enhanced': 'lrc', 'vtt_karaoke': 'vtt',
        'ttml_karaoke': 'ttml', 'srv3_karaoke': 'srv3',
        'audacity_karaoke': 'audacity', 'json3': 'json',
    }.get(fmt, fmt)
    return _LYRICS_EXPORT_EXTS.get(fmt) or ('lrc' if _looks_like_timed_lyrics(content) else 'txt')


def export_cached_lyrics() -> dict:
    """Export cached ONLINE lyrics to sidecar files next to songs that do not
    already have a local lyrics file. Never overwrites existing sidecars.
    Returns stats: {total: int, exported: int, skipped: int}."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT l.song_id, l.content_online, l.online_format, s.file_path "
            "FROM lyrics l JOIN songs s ON l.song_id = s.id "
            "WHERE l.content_online != ''"
        ).fetchall()
    finally:
        conn.close()

    exported = 0
    skipped = 0
    for row in rows:
        file_path = row['file_path']
        content = row['content_online']
        if not file_path or not content:
            continue
        p = Path(file_path)
        if not p.is_file():
            continue
        base = p.stem
        if any((p.parent / (base + ext)).is_file() for ext in _LYRICS_SIDECAR_EXTS):
            skipped += 1
            continue
        ext = _lyrics_export_ext(row['online_format'] or '', content)
        out_path = p.parent / f"{base}.{ext}"
        try:
            out_path.write_text(content, encoding='utf-8')
            exported += 1
        except Exception:
            skipped += 1
    return {'total': len(rows), 'exported': exported, 'skipped': skipped}


def count_unexported_lyrics() -> int:
    """Count songs with cached ONLINE lyrics and no local lyrics sidecar."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT s.file_path FROM lyrics l JOIN songs s ON l.song_id = s.id "
            "WHERE l.content_online != ''"
        ).fetchall()
    finally:
        conn.close()

    count = 0
    for row in rows:
        file_path = row['file_path']
        if not file_path:
            continue
        p = Path(file_path)
        if not p.is_file():
            continue
        base = p.stem
        if not any((p.parent / (base + ext)).is_file() for ext in _LYRICS_SIDECAR_EXTS):
            count += 1
    return count


def set_exclude_from_smart_dj(song_id: int, exclude: bool) -> None:
    """Mark a song as excluded (or not) from Smart DJ recommendations.
    Excluded songs are never picked by get_smart_dj(). Use case: skits,
    interludes, and other tracks that only make sense in album context.
    """
    conn = _connect()
    try:
        conn.execute(
            "UPDATE songs SET exclude_from_smart_dj = ? WHERE id = ?",
            (1 if exclude else 0, song_id),
        )
        conn.commit()
    finally:
        conn.close()


def set_favorite(song_id: int, favorite: bool):
    """Toggle favorite status."""
    conn = _connect()
    try:
        conn.execute("UPDATE songs SET favorite = ? WHERE id = ?", (1 if favorite else 0, song_id))
        conn.commit()
    finally:
        conn.close()


def get_library_json() -> str:
    """Return the full library as a JSON string (for bridge)."""
    return json.dumps(get_all_songs(), default=str)


def get_song_count() -> int:
    """Return the total number of songs in the library."""
    conn = _connect()
    try:
        row = conn.execute("SELECT COUNT(*) FROM songs").fetchone()
        return row[0]
    finally:
        conn.close()


def get_home_banner() -> list[dict]:
    """Return 20 songs: 10 recently played + 10 random (no thumbs-down), shuffled."""
    import random
    conn = _connect()
    try:
        base_where = ("AND cover_art_path IS NOT NULL AND cover_art_path != '' "
                      "AND cover_art_path != 'not-found'")
        recent = conn.execute(
            f"SELECT id, title, artist, album, cover_art_path, duration_ms, file_path "
            f"FROM songs WHERE last_played IS NOT NULL {base_where} "
            f"ORDER BY last_played DESC LIMIT 10"
        ).fetchall()

        # Pull 10 random songs from everything except recently played
        recent_ids = [r[0] for r in recent]
        if recent_ids:
            placeholders = ",".join("?" for _ in recent_ids)
            random_songs = conn.execute(
                f"SELECT id, title, artist, album, cover_art_path, duration_ms, file_path "
                f"FROM songs WHERE rating != 1 AND id NOT IN ({placeholders}) {base_where} "
                f"ORDER BY RANDOM() LIMIT 10",
                recent_ids,
            ).fetchall()
        else:
            random_songs = conn.execute(
                f"SELECT id, title, artist, album, cover_art_path, duration_ms, file_path "
                f"FROM songs WHERE rating != 1 {base_where} "
                f"ORDER BY RANDOM() LIMIT 10"
            ).fetchall()

        seen = set()
        merged = []
        for row in list(recent) + list(random_songs):
            song = _row_to_dict(row)
            if song["id"] not in seen:
                seen.add(song["id"])
                merged.append(song)

        if len(merged) < 20:
            if seen:
                placeholders = ",".join("?" for _ in seen)
                fill = conn.execute(
                    f"SELECT id, title, artist, album, cover_art_path, duration_ms, file_path "
                    f"FROM songs WHERE rating != 1 AND id NOT IN ({placeholders}) {base_where} "
                    f"ORDER BY RANDOM() LIMIT ?",
                    (*seen, 20 - len(merged)),
                ).fetchall()
            else:
                fill = conn.execute(
                    f"SELECT id, title, artist, album, cover_art_path, duration_ms, file_path "
                    f"FROM songs WHERE rating != 1 {base_where} "
                    f"ORDER BY RANDOM() LIMIT ?",
                    (20 - len(merged),),
                ).fetchall()
            merged.extend(_row_to_dict(r) for r in fill)

        random.shuffle(merged)
        return _with_cover_versions(merged)
    finally:
        conn.close()


def get_home_stats() -> dict:
    """Return total songs, total duration, and top 5 genres."""
    conn = _connect()
    try:
        total = conn.execute("SELECT COUNT(*) FROM songs").fetchone()[0]
        dur = conn.execute("SELECT COALESCE(SUM(duration_ms), 0) FROM songs").fetchone()[0]
        genres = conn.execute(
            "SELECT genre, COUNT(*) as cnt FROM songs "
            "WHERE genre IS NOT NULL AND genre != '' "
            "GROUP BY genre ORDER BY cnt DESC LIMIT 5"
        ).fetchall()
        return {
            "total_songs": total,
            "total_duration_ms": dur,
            "top_genres": [{"name": g["genre"], "count": g["cnt"]} for g in genres],
        }
    finally:
        conn.close()


def get_most_played(limit: int = 60) -> list[dict]:
    """Return top songs by play count for the home page scroller (bounded)."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT id, title, artist, album, cover_art_path, duration_ms, file_path, "
            "exclude_from_smart_dj "
            "FROM songs ORDER BY play_count DESC, RANDOM() LIMIT ?",
            (limit,)
        ).fetchall()
        return _with_cover_versions([_row_to_dict(r) for r in rows])
    finally:
        conn.close()


def get_recently_played(limit: int = 60) -> list[dict]:
    """Return songs that have been played at least once, ordered by last played (most recent first)."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT id, title, artist, album, cover_art_path, duration_ms, file_path "
            "FROM songs WHERE last_played IS NOT NULL "
            "ORDER BY last_played DESC LIMIT ?",
            (limit,)
        ).fetchall()
        return _with_cover_versions([_row_to_dict(r) for r in rows])
    finally:
        conn.close()


def get_random_songs(limit: int = 100) -> list[dict]:
    """Return songs in random order for the home Explore scroller (bounded)."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT id, title, artist, album, cover_art_path, duration_ms, file_path "
            "FROM songs ORDER BY RANDOM() LIMIT ?",
            (limit,)
        ).fetchall()
        return _with_cover_versions([_row_to_dict(r) for r in rows])
    finally:
        conn.close()


def get_favorite_songs(limit=20) -> list[dict]:
    """Return liked songs (rating=2) in random order for the home page."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT id, title, artist, album, cover_art_path, duration_ms, file_path, rating "
            "FROM songs WHERE rating=2 ORDER BY RANDOM() LIMIT ?",
            (limit,)
        ).fetchall()
        return _with_cover_versions([_row_to_dict(r) for r in rows])
    finally:
        conn.close()


def _peak_plays_in_window(times: list[datetime], days: int = 14) -> int:
    if not times:
        return 0
    span = timedelta(days=days)
    start = 0
    best = 0
    for end, current in enumerate(times):
        while current - times[start] > span:
            start += 1
        best = max(best, end - start + 1)
    return best


def get_rediscover_songs(
    limit: int = 12,
    min_peak: int = 15,
    dormant_days: int = 30,
) -> list[dict]:
    """Return dormant songs that had a strong burst of listening."""
    now = datetime.now()
    cutoff = (now - timedelta(days=dormant_days)).isoformat()
    conn = _connect()
    try:
        songs = conn.execute(
            "SELECT id, title, artist, album, cover_art_path, duration_ms, "
            "file_path, rating, play_count, last_played "
            "FROM songs WHERE last_played IS NOT NULL "
            "AND last_played <= ? AND rating != 1 AND exclude_from_smart_dj = 0 "
            "AND file_path != ''",
            (cutoff,),
        ).fetchall()
        if not songs:
            return []

        events = conn.execute(
            "SELECT play_events.song_id, play_events.played_at "
            "FROM play_events JOIN songs ON songs.id = play_events.song_id "
            "WHERE songs.last_played IS NOT NULL AND songs.last_played <= ? "
            "AND songs.rating != 1 AND songs.exclude_from_smart_dj = 0 "
            "ORDER BY play_events.song_id, play_events.played_at",
            (cutoff,),
        ).fetchall()
        times_by_song: dict[int, list[datetime]] = {}
        for event in events:
            try:
                when = datetime.fromisoformat(event["played_at"])
            except (TypeError, ValueError):
                continue
            times_by_song.setdefault(event["song_id"], []).append(when)

        candidates = []
        for row in songs:
            times = times_by_song.get(row["id"], [])
            peak = _peak_plays_in_window(times)
            if peak < min_peak:
                continue
            try:
                last = datetime.fromisoformat(row["last_played"])
            except (TypeError, ValueError):
                continue
            days_since = max(0.0, (now - last).total_seconds() / 86400)
            rating_bonus = 1.15 if row["rating"] == 2 else 1.0
            score = math.log1p(peak) * (1.0 + 0.5 * min(days_since / 30.0, 4.0)) * rating_bonus
            item = _row_to_dict(row)
            item["peak_14d"] = peak
            item["days_since_played"] = round(days_since, 1)
            item["rediscover_score"] = round(score, 4)
            candidates.append(item)

        candidates.sort(key=lambda item: (
            -item["rediscover_score"],
            -item["days_since_played"],
            -item["play_count"],
            item["title"].lower(),
        ))

        selected = []
        artist_counts: dict[str, int] = {}
        for item in candidates:
            artist = (item["artist"] or "").strip().lower()
            if artist_counts.get(artist, 0) >= 2:
                continue
            selected.append(item)
            if artist:
                artist_counts[artist] = artist_counts.get(artist, 0) + 1
            if len(selected) >= limit:
                break
        if len(selected) < limit:
            selected_ids = {item["id"] for item in selected}
            for item in candidates:
                if item["id"] in selected_ids:
                    continue
                selected.append(item)
                if len(selected) >= limit:
                    break
        return _with_cover_versions(selected)
    finally:
        conn.close()


# ── Playlists ──

def create_playlist(name: str, color: str = "") -> int:
    conn = _connect()
    try:
        cur = conn.execute(
            "INSERT INTO playlists (name, color) VALUES (?, ?)",
            (name or "New Playlist", color),
        )
        conn.commit()
        return cur.lastrowid
    finally:
        conn.close()


def get_playlists() -> list[dict]:
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT p.id, p.name, p.color, p.cover_art_path, p.sort_order, "
            "(SELECT COUNT(*) FROM playlist_songs ps WHERE ps.playlist_id = p.id) AS song_count "
            "FROM playlists p ORDER BY p.sort_order, p.id"
        ).fetchall()
        return _with_cover_versions([_row_to_dict(r) for r in rows])
    finally:
        conn.close()


def set_playlist_color(playlist_id: int, color: str) -> None:
    conn = _connect()
    try:
        conn.execute(
            "UPDATE playlists SET color = ?, updated_at = datetime('now') WHERE id = ?",
            (color or "", playlist_id),
        )
        conn.commit()
    finally:
        conn.close()


def rename_playlist(playlist_id: int, name: str) -> None:
    conn = _connect()
    try:
        conn.execute(
            "UPDATE playlists SET name = ?, updated_at = datetime('now') WHERE id = ?",
            (name, playlist_id),
        )
        conn.commit()
    finally:
        conn.close()


def delete_playlist(playlist_id: int) -> None:
    conn = _connect()
    try:
        conn.execute("DELETE FROM playlists WHERE id = ?", (playlist_id,))
        conn.commit()
    finally:
        conn.close()


def reorder_playlists(ordered_ids: list[int]) -> None:
    conn = _connect()
    try:
        for i, pid in enumerate(ordered_ids):
            conn.execute("UPDATE playlists SET sort_order = ? WHERE id = ?", (i, pid))
        conn.commit()
    finally:
        conn.close()


def get_playlist_songs(playlist_id: int) -> list[dict]:
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT s.* FROM playlist_songs ps JOIN songs s ON s.id = ps.song_id "
            "WHERE ps.playlist_id = ? ORDER BY ps.position, ps.date_added",
            (playlist_id,),
        ).fetchall()
        return _with_cover_versions([_row_to_dict(r) for r in rows])
    finally:
        conn.close()


def add_song_to_playlist(playlist_id: int, song_id: int) -> bool:
    """Add a song to a playlist. Returns False if it was already present."""
    conn = _connect()
    try:
        cur = conn.execute(
            "INSERT OR IGNORE INTO playlist_songs (playlist_id, song_id, position) "
            "VALUES (?, ?, (SELECT COALESCE(MAX(position), -1) + 1 FROM playlist_songs WHERE playlist_id = ?))",
            (playlist_id, song_id, playlist_id),
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def remove_song_from_playlist(playlist_id: int, song_id: int) -> None:
    conn = _connect()
    try:
        conn.execute(
            "DELETE FROM playlist_songs WHERE playlist_id = ? AND song_id = ?",
            (playlist_id, song_id),
        )
        conn.commit()
    finally:
        conn.close()


def reorder_playlist(playlist_id: int, ordered_song_ids: list[int]) -> None:
    conn = _connect()
    try:
        for i, sid in enumerate(ordered_song_ids):
            conn.execute(
                "UPDATE playlist_songs SET position = ? WHERE playlist_id = ? AND song_id = ?",
                (i, playlist_id, sid),
            )
        conn.commit()
    finally:
        conn.close()


def set_playlist_cover(playlist_id: int, path: str) -> None:
    conn = _connect()
    try:
        conn.execute(
            "UPDATE playlists SET cover_art_path = ?, updated_at = datetime('now') WHERE id = ?",
            (path, playlist_id),
        )
        conn.commit()
    finally:
        conn.close()


def save_playlist_cover(playlist_id: int, source: str) -> str:
    """Download/copy an image (URL or local path) into the playlist-covers dir,
    store it in the DB, and return the stored path (empty on failure)."""
    if not source:
        return ""
    cover_dir = _PLAYLIST_COVERS_DIR
    cover_dir.mkdir(parents=True, exist_ok=True)
    dest = cover_dir / f"playlist_{playlist_id}.jpg"
    try:
        if source.startswith("http://") or source.startswith("https://"):
            import urllib.request
            req = urllib.request.Request(source, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=15) as resp, open(dest, "wb") as f:
                f.write(resp.read())
        else:
            import shutil
            src = Path(source)
            if not src.is_file():
                return ""
            shutil.copy2(src, dest)
    except Exception as e:
        print(f"[Playlist] save_playlist_cover failed: {e}")
        return ""
    set_playlist_cover(playlist_id, str(dest))
    return str(dest)


def detect_audio_features(progress_cb=None) -> dict:
    """Run BPM/key detection on all songs with NULL values. Returns {detected: N, errors: N}.
    Calls progress_cb(msg) every 5 songs if provided."""
    if progress_cb:
        progress_cb("Detecting BPM/Key...")

    conn = _connect()
    total = 0
    detected = 0
    errors = 0
    try:
        rows = conn.execute(
            "SELECT id, file_path FROM songs WHERE file_path != '' AND (bpm IS NULL OR key_signature IS NULL)"
        ).fetchall()
        total = len(rows)
        print(f"[Library] detect_audio_features: {total} songs to process", flush=True)
        for i, row in enumerate(rows):
            file_path = Path(row["file_path"])
            if not file_path.is_file():
                continue
            try:
                bpm = _detect_bpm(file_path)
                key = _detect_key(file_path)
                if bpm is not None or key is not None:
                    updates = []
                    params = []
                    if bpm is not None:
                        updates.append("bpm = ?")
                        params.append(bpm)
                    if key is not None:
                        updates.append("key_signature = ?")
                        params.append(key)
                    params.append(row["id"])
                    conn.execute(
                        f"UPDATE songs SET {', '.join(updates)} WHERE id = ?",
                        params,
                    )
                    detected += 1
            except Exception as e:
                print(f"[Library] detect_audio_features failed {file_path.name}: {e}", flush=True)
                errors += 1
            if (i + 1) % 5 == 0:
                conn.commit()
                if progress_cb:
                    progress_cb(f"Detecting BPM/Key: {i + 1}/{total}")
        conn.commit()
    finally:
        conn.close()
    print(f"[Library] detect_audio_features done: {detected} detected, {errors} errors", flush=True)
    if progress_cb:
        progress_cb("BPM/Key detection done")
    return {"detected": detected, "errors": errors, "total": total}


# ── Folder Import ──

def _tag(tags, key):
    """Case-insensitive lookup of a tag key from ffprobe output."""
    target = key.lower()
    for k, v in tags.items():
        if k.lower() == target:
            return v
    return None


def _metadata_missing(meta: dict) -> bool:
    """Return True if any metadata field is missing/incomplete."""
    if not meta.get('artist', '').strip():
        return True
    if not meta.get('album', '').strip():
        return True
    if meta.get('track_num') is None:
        return True
    if not meta.get('cover_art_path', ''):
        return True
    return False


def _detect_cover_art(file_path: Path) -> str:
    """Check for existing cover art for a song. Returns the path if found."""
    parent = file_path.parent
    # 1. Check local art files
    for name in ("cover.jpg", "cover.png", "folder.jpg", "folder.png",
                 "front.jpg", "front.png", "AlbumArt.jpg"):
        cand = parent / name
        if cand.is_file():
            print(f"[aria-player] DETECT_COVER: {file_path.name} → '{cand}' (local file)", flush=True)
            return str(cand)
    # 2. Check embedded art — extract it to a real image file
    try:
        result = subprocess.run(
            [FFPROBE, "-v", "quiet", "-print_format", "json",
             "-show_streams", "-select_streams", "v", str(file_path)],
            capture_output=True, text=True, timeout=5,
            env=clean_env(),
        )
        has_embedded = False
        if result.returncode == 0 and result.stdout:
            data = json.loads(result.stdout)
            for s in data.get("streams", []):
                if s.get("disposition", {}).get("attached_pic") == 1:
                    has_embedded = True
                    break
                if s.get("codec_name") in ("mjpeg", "png"):
                    has_embedded = True
                    break
        if has_embedded:
            cover_path = parent / "cover.jpg"
            try:
                subprocess.run(
                    [FFMPEG, "-y", "-i", str(file_path),
                     "-an", "-vcodec", "copy", str(cover_path)],
                    capture_output=True, timeout=30,
                    env=clean_env(),
                )
                if cover_path.is_file():
                    print(f"[aria-player] DETECT_COVER: {file_path.name} → '{cover_path}' (extracted embedded)", flush=True)
                    return str(cover_path)
            except Exception:
                pass
    except Exception:
        pass
    print(f"[aria-player] DETECT_COVER: {file_path.name} → '' (nothing found)", flush=True)
    return ""


def _extract_audio_sample(file_path: Path, duration: int = 30) -> str | None:
    """Extract a short WAV snippet for analysis. Returns temp file path or None."""
    tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
    tmp.close()
    try:
        result = subprocess.run(
            [FFMPEG, "-y", "-i", str(file_path), "-t", str(duration),
             "-vn", "-acodec", "pcm_s16le", "-ar", "22050", "-ac", "1",
             tmp.name],
            capture_output=True, timeout=15,
            env=clean_env(),
        )
        if result.returncode == 0 and Path(tmp.name).is_file():
            return tmp.name
        return None
    except Exception:
        return None


def _detect_bpm(file_path: Path) -> float | None:
    """Detect BPM from an audio file. Returns float or None."""
    sample_path = _extract_audio_sample(file_path, 30)
    if not sample_path:
        return None
    try:
        import soundfile as sf
        from app import audio_features
        y, sr = sf.read(sample_path, dtype="float32")
        if y.ndim > 1:
            y = y[:, 0]
        return audio_features.estimate_tempo(y, sr)
    except Exception as e:
        print(f"[Library] bpmDetect error {file_path.name}: {e}", flush=True)
    finally:
        try: os.unlink(sample_path)
        except OSError: pass
    return None


def _detect_key(file_path: Path) -> str | None:
    """Detect musical key from an audio file. Returns key name or None."""
    sample_path = _extract_audio_sample(file_path, 30)
    if not sample_path:
        return None
    try:
        import soundfile as sf
        from app import audio_features
        y, sr = sf.read(sample_path, dtype="float32")
        if y.ndim > 1:
            y = y[:, 0]
        return audio_features.estimate_key(y, sr)
    except Exception:
        pass
    finally:
        try:
            os.unlink(sample_path)
        except OSError:
            pass
    return None


def _extract_metadata(file_path: Path, detect_cover: bool = True) -> dict:
    """Extract metadata from an audio file using ffprobe, falling back to filename.

    detect_cover=False avoids extracting embedded art beside the file, which
    is important for transient playback of files outside the library.
    """
    title = file_path.stem
    artist = ''
    album = ''
    genre = ''
    year = None
    bpm = None
    key_signature = None
    duration_ms = 0
    track_num = None

    try:
        result = subprocess.run(
            [
                FFPROBE,
                "-v", "quiet",
                "-print_format", "json",
                "-show_format",
                "-show_streams",
                str(file_path),
            ],
            capture_output=True, text=True, timeout=5,
            env=clean_env(),
        )
        if result.returncode == 0 and result.stdout:
            data = json.loads(result.stdout)
            fmt = data.get("format", {})
            if "duration" in fmt:
                duration_ms = int(float(fmt["duration"]) * 1000)

            # Read tags — try format.tags first, then fall back to
            # the first audio stream's tags (some FLAC files store
            # Vorbis comments in stream metadata, not format metadata).
            tags = fmt.get("tags", {})
            if not tags.get("title") and not tags.get("artist"):
                for s in data.get("streams", []):
                    if s.get("codec_type") == "audio" and s.get("tags"):
                        tags = s["tags"]
                        break

            # ffprobe returns tag keys in whatever case the file uses
            # (e.g., "ARTIST" vs "artist"). Normalize to lowercase lookups.
            title = _tag(tags, "title") or title
            artist = _tag(tags, "artist") or artist
            album = _tag(tags, "album") or album
            genre = (_tag(tags, "genre") or "").replace(";", ",").replace("/", ",")
            date_val = _tag(tags, "date")
            if date_val:
                try:
                    year = int(date_val[:4])
                except (ValueError, TypeError):
                    pass
            bpm_val = _tag(tags, "bpm") or _tag(tags, "tbpm")
            if bpm_val:
                try:
                    bpm = float(bpm_val)
                except (ValueError, TypeError):
                    pass
            key_val = _tag(tags, "key") or _tag(tags, "initialkey") or _tag(tags, "tkey")
            if key_val:
                key_signature = key_val
            tn = _tag(tags, "track")
            if tn:
                try:
                    track_num = int(tn.split("/")[0])
                except (ValueError, IndexError):
                    pass
    except Exception:
        pass

    # Check for cover art: local files or embedded in the audio
    cover_art = _detect_cover_art(file_path) if detect_cover else ""

    return {
        'title': title,
        'artist': artist,
        'album': album,
        'genre': genre,
        'year': year,
        'bpm': bpm,
        'key_signature': key_signature,
        'duration_ms': duration_ms,
        'track_num': track_num,
        'cover_art_path': cover_art,
    }


def import_folder(folder_path: str, scope: str = "none", detect_features: bool = False,
                  min_duration_sec: int = 0) -> str:
    """Scan a folder for audio files and add them to the library.

    scope: 'none' (just add), 'fast' or 'full'. When scope != 'none', newly
    imported songs missing metadata are queued for the background lookup
    (metadata, genre, artist images) with the given scope. When
    detect_features is True, newly imported songs missing BPM/key are queued
    for local analysis. If min_duration_sec > 0, files shorter than this are
    skipped.

    Returns a JSON string with import results: {"imported": N, "skipped": N, "errors": N}
    """
    if scope not in ("none", "fast", "full"):
        scope = "none"
    folder = Path(folder_path)
    if not folder.is_dir():
        return json.dumps({"imported": 0, "skipped": 0, "errors": 1})

    imported = 0
    skipped = 0
    errors = 0

    for root, dirs, files in os.walk(folder):
        for fname in files:
            fpath = Path(root) / fname
            if fpath.suffix.lower() not in AUDIO_EXTENSIONS:
                continue

            try:
                # Check if already in library
                existing = get_song_by_path(str(fpath))
                if existing:
                    # If duration is missing (from old imports before _extract_metadata),
                    # update it now along with other metadata.
                    if not existing.get('duration_ms'):
                        meta = _extract_metadata(fpath)
                        if meta.get('duration_ms'):
                            conn = _connect()
                            try:
                                conn.execute(
                                    "UPDATE songs SET duration_ms=?, title=?, artist=?, album=? WHERE id=?",
                                    (meta['duration_ms'], meta['title'], meta['artist'], meta['album'], existing['id'])
                                )
                                conn.commit()
                            finally:
                                conn.close()
                    skipped += 1
                    continue

                meta = _extract_metadata(fpath)
                if min_duration_sec > 0 and meta['duration_ms'] > 0:
                    if meta['duration_ms'] < min_duration_sec * 1000:
                        skipped += 1
                        continue
                song = {
                    'title': meta['title'],
                    'artist': meta['artist'],
                    'album': meta['album'],
                    'genre': meta.get('genre', ''),
                    'year': meta.get('year'),
                    'bpm': meta.get('bpm'),
                    'key_signature': meta.get('key_signature', ''),
                    'track_num': meta['track_num'],
                    'duration_ms': meta['duration_ms'],
                    'cover_art_path': meta.get('cover_art_path', ''),
                    'file_path': str(fpath),
                    'file_name': fpath.name,
                    'format': fpath.suffix.lower().lstrip('.'),
                }
                insert_song(song)
                imported += 1
                need_meta = scope != "none" and _metadata_missing(meta)
                need_bpmkey = detect_features and (not meta.get("bpm") or not meta.get("key_signature"))
                if need_meta or need_bpmkey:
                    from app.metadata import add_to_queue
                    last_id = get_song_by_path(str(fpath))
                    if last_id:
                        missing = ([f for f in ("artist", "album", "year", "genre", "cover_art_path")
                                    if not meta.get(f)] if need_meta else [])
                        add_to_queue(
                            last_id["id"],
                            detect_features=detect_features,
                            fetch_artist_images=(scope != "none"),
                            missing_fields=json.dumps(missing),
                            scope=scope if scope != "none" else "full",
                        )
            except Exception as e:
                logger.warning("[Library] Failed to import %s: %s", fpath, e)
                errors += 1

    logger.info("[Library] Import complete: %d imported, %d skipped, %d errors", imported, skipped, errors)

    # Purge songs in this folder that no longer exist on disk
    removed = 0
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT id, file_path FROM songs WHERE file_path LIKE ? OR file_path = ?",
            (str(folder) + "/%", str(folder)),
        ).fetchall()
        to_delete = [row["id"] for row in rows if not Path(row["file_path"]).is_file()]
        if to_delete:
            _purge_song_deps(conn, to_delete)
            placeholders = ",".join("?" for _ in to_delete)
            conn.execute(f"DELETE FROM songs WHERE id IN ({placeholders})", to_delete)
            removed = len(to_delete)
            logger.info("[Library] Cleaned up %d deleted files", removed)
        conn.commit()
    finally:
        conn.close()

    return json.dumps({"imported": imported, "skipped": skipped, "errors": errors, "removed": removed})


def import_restored_files(file_paths: list[str]) -> str:
    """Import only the exact files restored from a backup.

    Unlike import_folder, this never walks directories and never purges
    anything. Files already present in the DB are skipped.
    """
    imported = 0
    skipped = 0
    errors = 0
    seen: set[str] = set()
    for raw in file_paths or []:
        text = str(raw or "")
        if not text or text in seen:
            continue
        seen.add(text)
        path = Path(text)
        if path.suffix.lower() not in AUDIO_EXTENSIONS or not path.is_file():
            skipped += 1
            continue
        try:
            if get_song_by_path(str(path)):
                skipped += 1
                continue
            meta = _extract_metadata(path)
            insert_song({
                "title": meta["title"],
                "artist": meta["artist"],
                "album": meta["album"],
                "genre": meta.get("genre", ""),
                "year": meta.get("year"),
                "bpm": meta.get("bpm"),
                "key_signature": meta.get("key_signature", ""),
                "track_num": meta["track_num"],
                "duration_ms": meta["duration_ms"],
                "cover_art_path": meta.get("cover_art_path", ""),
                "file_path": str(path),
                "file_name": path.name,
                "format": path.suffix.lower().lstrip("."),
            })
            imported += 1
        except Exception as exc:
            logger.warning("[Library] Failed to import restored file %s: %s", path, exc)
            errors += 1
    logger.info(
        "[Library] Restore import complete: %d imported, %d skipped, %d errors",
        imported, skipped, errors,
    )
    return json.dumps({"imported": imported, "skipped": skipped, "errors": errors})


def update_album_metadata(song_id: int, fields: dict) -> int:
    """Apply fields to all songs sharing the same artist+album.
    Returns the number of songs updated."""
    if not fields:
        return 0
    allowed = {"genre", "year", "cover_art_path", "artist", "album", "other_tags"}
    updates = {k: v for k, v in fields.items() if k in allowed}
    if not updates:
        return 0
    conn = _connect()
    try:
        seed = conn.execute("SELECT artist, album FROM songs WHERE id = ?", (song_id,)).fetchone()
        if not seed or not seed["artist"] or not seed["album"]:
            return 0
        set_clause = ", ".join(f"{k} = ?" for k in updates)
        values = list(updates.values()) + [seed["artist"], seed["album"]]
        cur = conn.execute(
            f"UPDATE songs SET {set_clause} WHERE artist = ? AND album = ?",
            values,
        )
        conn.commit()
        return cur.rowcount
    finally:
        conn.close()


def get_album_song_count(song_id: int) -> int:
    """Return how many OTHER songs share the same artist+album."""
    conn = _connect()
    try:
        row = conn.execute("SELECT artist, album FROM songs WHERE id = ?", (song_id,)).fetchone()
        if not row or not row["artist"] or not row["album"]:
            return 0
        cnt = conn.execute(
            "SELECT COUNT(*) FROM songs WHERE artist = ? AND album = ? AND id != ?",
            (row["artist"], row["album"], song_id),
        ).fetchone()
        return int(cnt[0]) if cnt else 0
    finally:
        conn.close()


def get_album_songs(song_id: int) -> list[dict]:
    """Return all songs in the same album (including the seed)."""
    conn = _connect()
    try:
        row = conn.execute("SELECT artist, album FROM songs WHERE id = ?", (song_id,)).fetchone()
        if not row or not row["artist"] or not row["album"]:
            return []
        rows = conn.execute(
            "SELECT * FROM songs WHERE artist = ? AND album = ?",
            (row["artist"], row["album"]),
        ).fetchall()
        return _with_cover_versions([_row_to_dict(r) for r in rows])
    finally:
        conn.close()


def _normalize_artist_key(artist: str) -> str:
    """Return a lowercase key with collaboration suffixes stripped.
    'Atreyu;Tommy Lee', 'A & B feat. C', 'X / Y' all → just the first name."""
    s = artist.strip().lower()
    for sep in (';', ' feat. ', ' ft. ', ' featuring ', ' & ', ' vs. ', ' vs ', ' / '):
        idx = s.find(sep)
        if idx != -1:
            s = s[:idx]
    if ',' in s:
        idx = s.find(',')
        if idx != -1:
            s = s[:idx]
    for sep in (' \u2014 ', ' - ', '- '):
        idx = s.find(sep)
        if idx != -1:
            s = s[:idx]
    idx = s.find(' as ')
    if idx != -1:
        s = s[:idx]
    return s.strip()


def _parse_artist_names(artist: str) -> list[str]:
    """Split on collaboration separators to extract all contributing names.
    'A & B feat. C / D' → ['A', 'B', 'C', 'D']."""
    s = artist.strip()
    seps = [';', ' feat. ', ' ft. ', ' featuring ', ' & ', ' vs. ', ' Vs. ', ' VS ', ' / ']
    for sep in seps:
        s = s.replace(sep, '|||')
    if ',' in s:
        s = s.replace(',', '|||')
    return [n.strip() for n in s.split('|||') if n.strip()]


def _artist_image_path(artist_name: str, fallback_cover: str = "") -> str:
    """Return the best artist image path: cache → cover art fallback."""
    cache_file = _ARTIST_BIO_CACHE_FILE
    try:
        if cache_file.exists():
            cache = json.loads(cache_file.read_text(encoding="utf-8"))
            key = f"artist_data|{artist_name.lower().strip()}"
            if key in cache and cache[key] and isinstance(cache[key], dict):
                ip = _repair_artist_image_path(cache[key].get("image_path", ""))
                if ip and os.path.exists(ip):
                    return ip
            # Fallback: scan for any matching key
            for ck, cv in cache.items():
                if cv and isinstance(cv, dict) and ck.startswith("artist_data|"):
                    ip = _repair_artist_image_path(cv.get("image_path", ""))
                    if ip and os.path.exists(ip) and artist_name.lower().strip() in ck.lower():
                        return ip
    except Exception:
        pass
    return fallback_cover


def get_artists(hide_collaborations: bool = False) -> list[dict]:
    """Return artists grouped by normalized key, with album counts.
    Picks the most common casing per group. Sorted alphabetically.

    If hide_collaborations is True, multi-artist entries like
    'Linkin Park / Jay-Z' only count toward the primary artist."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT artist, COUNT(*) AS song_count FROM songs WHERE artist != '' GROUP BY artist"
        ).fetchall()
    finally:
        conn.close()

    groups: dict[str, dict[str, int]] = {}
    display_counts: dict[str, dict[str, int]] = {}
    for row in rows:
        a = row["artist"]
        sc = row["song_count"]
        names = _parse_artist_names(a)
        if hide_collaborations:
            names = names[:1]
        for name in names:
            key = _normalize_artist_key(name)
            if key not in groups:
                groups[key] = {}
                display_counts[key] = {}
            groups[key][a] = groups[key].get(a, 0) + sc
            display_counts[key][name] = display_counts[key].get(name, 0) + sc

    conn = _connect()
    try:
        result: list[dict] = []
        for key, variants in groups.items():
            artist_names = list(variants.keys())
            placeholders = ",".join("?" for _ in artist_names)
            cnt = conn.execute(
                f"SELECT COUNT(DISTINCT album) FROM songs WHERE artist IN ({placeholders}) AND album != ''",
                artist_names,
            ).fetchone()
            # Cover art fallback from most-played song
            cover_row = conn.execute(
                f"SELECT cover_art_path FROM songs WHERE artist IN ({placeholders}) "
                f"AND cover_art_path != '' AND cover_art_path != 'not-found' "
                f"ORDER BY play_count DESC LIMIT 1",
                artist_names,
            ).fetchone()
            best_display = max(display_counts[key].items(), key=lambda x: x[1])
            image_path = _artist_image_path(best_display[0], cover_row["cover_art_path"] if cover_row else "")
            result.append({
                "artist": best_display[0],
                "album_count": int(cnt[0]) if cnt else 0,
                "image_path": image_path,
            })
    finally:
        conn.close()

    _with_cover_versions(result, path_key="image_path", version_key="image_version")
    result.sort(key=lambda x: x["artist"].lower())
    return result


def store_artist_mbid(artist_name: str, mbid: str) -> None:
    """Upsert an artist MBID into the artist_mbids cache table."""
    if not artist_name or not mbid:
        return
    conn = _connect()
    try:
        conn.execute(
            "INSERT INTO artist_mbids (artist, mbid) VALUES (?, ?)"
            " ON CONFLICT(artist) DO UPDATE SET mbid = excluded.mbid",
            (artist_name, mbid),
        )
        conn.commit()
    finally:
        conn.close()


def get_artist_mbid(artist_name: str) -> str | None:
    """Return the MusicBrainz artist MBID for an artist, or None."""
    if not artist_name:
        return None
    key = _normalize_artist_key(artist_name)
    conn = _connect()
    try:
        all_artists = conn.execute(
            "SELECT DISTINCT artist FROM songs WHERE artist != ''"
        ).fetchall()
        matching = [
            r["artist"] for r in all_artists
            if key in {_normalize_artist_key(n) for n in _parse_artist_names(r["artist"])}
        ]
        if not matching:
            return None
        placeholders = ",".join("?" for _ in matching)
        row = conn.execute(
            f"SELECT mbid FROM artist_mbids WHERE artist IN ({placeholders}) LIMIT 1",
            matching,
        ).fetchone()
        return row["mbid"] if row else None
    finally:
        conn.close()


def get_top_songs_by_artist(artist_name: str, limit: int = 5) -> list[dict]:
    """Return top songs for a normalized artist by play count."""
    if not artist_name:
        return []
    key = _normalize_artist_key(artist_name)
    conn = _connect()
    try:
        all_artists = conn.execute(
            "SELECT DISTINCT artist FROM songs WHERE artist != ''"
        ).fetchall()
        matching = [
            r["artist"] for r in all_artists
            if key in {_normalize_artist_key(n) for n in _parse_artist_names(r["artist"])}
        ]
        if not matching:
            return []
        placeholders = ",".join("?" for _ in matching)
        rows = conn.execute(
            f"SELECT * FROM songs WHERE artist IN ({placeholders}) "
            f"ORDER BY play_count DESC LIMIT {int(limit)}",
            matching,
        ).fetchall()
        return _with_cover_versions([_row_to_dict(r) for r in rows])
    finally:
        conn.close()


def get_artists_with_missing_metadata(include_bpm: bool = False) -> list[dict]:
    """Return artists that have at least one song with missing metadata,
    along with the number of distinct albums containing such songs.
    Does NOT normalize multi-artist names — returns raw artist column values."""
    conn = _connect()
    try:
        clauses = [
            "(artist IS NULL OR TRIM(artist) = '')",
            "(album IS NULL OR TRIM(album) = '')",
            "(genre IS NULL OR TRIM(genre) = '')",
            "(year IS NULL OR year = 0)",
            "(cover_art_path IS NULL OR TRIM(cover_art_path) = '' "
            "OR cover_art_path = 'not-found')",
        ]
        if include_bpm:
            clauses.append("(bpm IS NULL OR bpm = 0)")
            clauses.append("(key_signature IS NULL OR TRIM(key_signature) = '')")
        where = " OR ".join(clauses)
        rows = conn.execute(
            f"SELECT artist, COUNT(DISTINCT album) AS album_count "
            f"FROM songs WHERE ({where}) AND artist IS NOT NULL AND TRIM(artist) != '' "
            f"GROUP BY artist ORDER BY artist COLLATE NOCASE"
        ).fetchall()
        return [{"artist": r["artist"], "album_count": r["album_count"]} for r in rows]
    finally:
        conn.close()


def get_songs_by_album(album_name: str) -> list[dict]:
    """Return all songs in a given album, sorted by track_num then title.
    Includes full metadata needed for card rendering."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT * FROM songs WHERE album = ? AND album != '' "
            "ORDER BY track_num, title COLLATE NOCASE",
            (album_name,),
        ).fetchall()
        return _with_cover_versions([_row_to_dict(r) for r in rows])
    finally:
        conn.close()


def get_albums_by_artist(artist: str) -> list[dict]:
    """Return albums for a normalized artist — matches all case/suffix variants.
    Includes total_song_count across all artists for each album."""
    key = _normalize_artist_key(artist)
    conn = _connect()
    try:
        all_artists = conn.execute(
            "SELECT DISTINCT artist FROM songs WHERE artist != ''"
        ).fetchall()
        matching = [
            r["artist"] for r in all_artists
            if key in {_normalize_artist_key(n) for n in _parse_artist_names(r["artist"])}
        ]
        if not matching:
            matching = [artist]

        placeholders = ",".join("?" for _ in matching)
        rows = conn.execute(
            f"SELECT album, year, COUNT(*) AS song_count, "
            f"MIN(id) AS first_song_id, "
            f"MAX(CASE WHEN cover_art_path != '' AND cover_art_path != 'not-found' THEN cover_art_path END) AS cover_art_path "
            f"FROM songs WHERE artist IN ({placeholders}) AND album != '' "
            f"GROUP BY album ORDER BY album COLLATE NOCASE",
            matching,
        ).fetchall()
        albums = [_row_to_dict(r) for r in rows]
        for alb in albums:
            cnt = conn.execute("SELECT COUNT(*) FROM songs WHERE album = ?", (alb["album"],)).fetchone()
            alb["total_song_count"] = int(cnt[0]) if cnt else alb["song_count"]
        return _with_cover_versions(albums)
    finally:
        conn.close()


def get_all_albums() -> list[dict]:
    """Return all distinct albums from every artist, ordered by artist then album.
    Each entry includes cover art, year, song count, and the primary artist name."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT album, "
            "MIN(artist) AS _artist_sort, "
            "MAX(year) AS year, "
            "COUNT(*) AS song_count, "
            "MIN(id) AS first_song_id, "
            "MAX(CASE WHEN cover_art_path != '' AND cover_art_path != 'not-found' THEN cover_art_path END) AS cover_art_path "
            "FROM songs WHERE album != '' "
            "GROUP BY album "
            "ORDER BY _artist_sort COLLATE NOCASE, album COLLATE NOCASE"
        ).fetchall()
        albums = [_row_to_dict(r) for r in rows]

        # Pick the artist display name that matches get_artists() —
        # i.e. the globally most common casing for the normalized
        # artist key, NOT the per-album most common. This ensures
        # both the Artists page and the Albums page show identical
        # artist names.
        all_rows = conn.execute(
            "SELECT artist, COUNT(*) AS cnt FROM songs "
            "WHERE artist != '' GROUP BY artist ORDER BY cnt DESC"
        ).fetchall()
        global_display: dict[str, str] = {}
        for row in all_rows:
            names = _parse_artist_names(row["artist"])
            for name in names:
                key = _normalize_artist_key(name)
                if key not in global_display:
                    global_display[key] = row["artist"]

        for alb in albums:
            sort_key = _normalize_artist_key(alb["_artist_sort"])
            if sort_key in global_display:
                alb["artist"] = global_display[sort_key]
            else:
                alb["artist"] = alb["_artist_sort"]
        return _with_cover_versions(albums)
    finally:
        conn.close()


def get_albums_by_artist_with_missing(artist: str, include_bpm: bool = False) -> list[dict]:
    """Like get_albums_by_artist but only returns albums that have at least
    one song with missing metadata fields (same criteria as count_songs_needing_online_lookup).
    song_count = songs with missing metadata within the album.
    total_song_count = all songs in the album (for accurate display)."""
    key = _normalize_artist_key(artist)
    conn = _connect()
    try:
        all_artists = conn.execute(
            "SELECT DISTINCT artist FROM songs WHERE artist != ''"
        ).fetchall()
        matching = [
            r["artist"] for r in all_artists
            if key in {_normalize_artist_key(n) for n in _parse_artist_names(r["artist"])}
        ]
        if not matching:
            matching = [artist]

        clauses = [
            "(artist IS NULL OR TRIM(artist) = '')",
            "(album IS NULL OR TRIM(album) = '')",
            "(genre IS NULL OR TRIM(genre) = '')",
            "(year IS NULL OR year = 0)",
            "(cover_art_path IS NULL OR TRIM(cover_art_path) = '' "
            "OR cover_art_path = 'not-found')",
        ]
        if include_bpm:
            clauses.append("(bpm IS NULL OR bpm = 0)")
            clauses.append("(key_signature IS NULL OR TRIM(key_signature) = '')")
        missing_where = " OR ".join(clauses)

        placeholders = ",".join("?" for _ in matching)
        rows = conn.execute(
            f"SELECT album, year, COUNT(*) AS song_count, "
            f"MIN(id) AS first_song_id, "
            f"MAX(CASE WHEN cover_art_path != '' AND cover_art_path != 'not-found' THEN cover_art_path END) AS cover_art_path "
            f"FROM songs WHERE artist IN ({placeholders}) AND album != '' "
            f"AND ({missing_where}) "
            f"GROUP BY album ORDER BY album COLLATE NOCASE",
            matching,
        ).fetchall()
        albums = [_row_to_dict(r) for r in rows]
        for alb in albums:
            cnt = conn.execute("SELECT COUNT(*) FROM songs WHERE album = ?", (alb["album"],)).fetchone()
            alb["total_song_count"] = int(cnt[0]) if cnt else alb["song_count"]
        return _with_cover_versions(albums)
    finally:
        conn.close()


def get_album_metadata(album: str) -> dict | None:
    """Return aggregated metadata across all songs in an album (any artist)."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT album, genre, MAX(year) AS year, "
            "MAX(CASE WHEN cover_art_path != '' AND cover_art_path != 'not-found' THEN cover_art_path END) AS cover_art_path, " 
            "MAX(other_tags) AS other_tags, "
            "COUNT(*) AS song_count, "
            "MIN(id) AS id, MIN(file_path) AS file_path "
            "FROM songs WHERE album = ? GROUP BY album",
            (album,),
        ).fetchone()
        result = _row_to_dict(row) if row else None
        return result
    finally:
        conn.close()


def get_album_artist_count(album: str) -> int:
    """Return the number of distinct artist strings for an album.
    > 1 means a compilation or soundtrack with multiple artists."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT COUNT(DISTINCT artist) FROM songs WHERE album = ? AND artist != ''",
            (album,),
        ).fetchone()
        return int(row[0]) if row else 0
    finally:
        conn.close()


# ── Smart DJ ──────────────────────────────────────────────────────────

# Circle of fifths for harmonic key matching (1 step = perfect 5th/4th)
_CIRCLE = ["C", "G", "D", "A", "E", "B", "F#", "Gb", "Db", "Ab", "Eb", "Bb", "F",
           "Am", "Em", "Bm", "F#m", "C#m", "G#m", "D#m", "Bbm", "Fm", "Cm", "Gm", "Dm"]

def _key_distance(k1: str, k2: str) -> int | None:
    """Return 0=same, 1=adjacent on circle, None=no relation."""
    k1l, k2l = k1.strip().lower(), k2.strip().lower()
    if k1l == k2l:
        return 0
    try:
        i1 = next(i for i, k in enumerate(_CIRCLE) if k.lower() == k1l)
        i2 = next(i for i, k in enumerate(_CIRCLE) if k.lower() == k2l)
        dist = min(abs(i1 - i2), len(_CIRCLE) - abs(i1 - i2))
        return dist
    except StopIteration:
        return None


def _write_smart_dj_log(seed: dict, scored: list, limit: int) -> None:
    """Write detailed Smart DJ scoring log to the XDG state dir."""
    log_path = _SMART_DJ_LOG
    try:
        with open(log_path, "a") as f:
            f.write("=" * 80 + "\n")
            f.write(f"SMART DJ — {datetime.now().isoformat()}\n")
            f.write("=" * 80 + "\n")
            f.write(f"\nSEED: id={seed['id']}  {seed.get('artist','?')} — {seed.get('title','?')}\n")
            f.write(f"  genre={seed.get('genre','')!r}  bpm={seed.get('bpm')}  key={seed.get('key_signature','')!r}\n")
            f.write(f"  album={seed.get('album','')!r}  plays={seed.get('play_count',0)}  rating={seed.get('rating',0)}\n")
            f.write(f"\nTOP {limit * 2} SCORED (before shuffle):\n")
            f.write(f"  {'RANK':>4}  {'SCORE':>6}  {'genre':>5} {'bpm':>4} {'key':>4} {'recent':>6} {'artist':>6} {'album':>5} {'plays':>5} {'rating':>6} {'skip':>5}  ARTIST — TITLE\n")
            f.write(f"  {'-'*4}  {'-'*6}  {'-'*5} {'-'*4} {'-'*4} {'-'*6} {'-'*6} {'-'*5} {'-'*5} {'-'*6} {'-'*5}  {'-'*30}\n")
            top = scored[:min(len(scored), limit * 2)]
            for i, (s, score, bd) in enumerate(top):
                f.write(
                    f"  {i+1:4d}  {score:6.1f}  "
                    f"{bd['genre']:5d} {bd['bpm']:4d} {bd['key']:4d} {bd['recent']:6d} {bd['artist']:6d} {bd['album']:5d} {bd['plays']:5.1f} {bd['rating']:6.1f} {bd['skip']:5.1f}  "
                    f"{s.get('artist','?')[:25]} — {s.get('title','?')[:40]}\n"
                )
            f.write(f"\n  Total songs scored: {len(scored)}\n")
            f.write("\n")
    except Exception:
        pass


def get_smart_dj(seed_id: int, exclude_ids: list[int] | None = None, limit: int = 30) -> list[dict]:
    """Score all songs against a seed for Smart DJ recommendations.

    Scoring factors (all opt-in, only apply when data is available):
      - Same genre (+3)
      - BPM within 10% (+3), within 20% (+1)
      - Same key (+2), adjacent key (+1)
      - Different artist vs last 2 in queue (+1)
      - Same artist 3+ in last 30 (-10)
      - Artist >20% of last 30 picks (-5)
      - Same album as seed (+1)
      - Recently played (last 4h) and same genre (+2)
      - Play count (+0.1 per play, max +2)
      - Rating (+0.5 per star, max +2)
      - Skip count (-0.5 per skip)
    """
    seed = get_song(seed_id)
    if not seed:
        return []

    exclude = set(exclude_ids or [])
    exclude.add(seed_id)

    conn = _connect()
    try:
        all_rows = conn.execute(
            "SELECT id, title, artist, album, genre, bpm, key_signature, "
            "play_count, skip_count, rating, last_played, cover_art_path, "
            "duration_ms, file_path "
            "FROM songs WHERE file_path != '' AND id != ? "
            "AND exclude_from_smart_dj = 0",
            (seed_id,),
        ).fetchall()

        now_ts = time.time()
        scored = []
        genre_hits = 0
        bpm_hits = 0

        for row in all_rows:
            s = dict(row)
            bd = {"genre": 0, "bpm": 0, "key": 0, "recent": 0, "artist": 0, "album": 0, "plays": 0, "rating": 0, "skip": 0}
            if s["id"] in exclude:
                continue
            score = 0.0

            # Genre match — treat as comma-separated tags, any overlap = match
            seed_genres = set(g.strip().lower() for g in (seed.get("genre") or "").replace(";", ",").split(",") if g.strip())
            s_genres = set(g.strip().lower() for g in (s.get("genre") or "").replace(";", ",").split(",") if g.strip())
            if seed_genres and s_genres:
                if seed_genres & s_genres:
                    score += 3; bd["genre"] = 3; genre_hits += 1
                else:
                    score -= 3; bd["genre"] = -3

            # BPM proximity
            s_bpm = s.get("bpm")
            seed_bpm = seed.get("bpm")
            if s_bpm and seed_bpm and s_bpm > 0 and seed_bpm > 0:
                diff = abs(s_bpm - seed_bpm) / seed_bpm
                if diff < 0.1:
                    score += 3; bd["bpm"] = 3; bpm_hits += 1
                elif diff < 0.2:
                    score += 1; bd["bpm"] = 1

            # Key matching
            s_key = s.get("key_signature")
            seed_key = seed.get("key_signature")
            if s_key and seed_key and s_key.strip() and seed_key.strip():
                dist = _key_distance(s_key, seed_key)
                if dist == 0:
                    score += 2; bd["key"] = 2
                elif dist == 1:
                    score += 1; bd["key"] = 1

            # Recently played
            if s.get("last_played"):
                try:
                    if seed_genres and s_genres and (seed_genres & s_genres):
                        import datetime as dt
                        lp = dt.datetime.fromisoformat(s["last_played"])
                        age_h = (now_ts - lp.timestamp()) / 3600
                        if age_h < 4:
                            score += 2; bd["recent"] = 2
                except (ValueError, OSError):
                    pass

            # Different artist
            if s.get("artist") and seed.get("artist") and s["artist"].strip().lower() != seed["artist"].strip().lower():
                score += 1; bd["artist"] = 1

            # Same album
            if s.get("album") and seed.get("album") and s["album"].strip().lower() == seed["album"].strip().lower():
                score += 1; bd["album"] = 1

            # Play count
            pc = s.get("play_count") or 0
            v = min(2.0, pc * 0.1)
            score += v; bd["plays"] = round(v, 1)

            # Rating: heart (+1.0), broken heart (-0.5), unrated (0)
            rt = s.get("rating") or 0
            if rt == 2:
                v2 = 1.0
            elif rt == 1:
                v2 = -0.5
            else:
                v2 = 0
            score += v2; bd["rating"] = round(v2, 1)

            # Skip count
            sk = s.get("skip_count") or 0
            v3 = sk * 0.5
            score -= v3; bd["skip"] = -round(v3, 1)

            scored.append((s, score, bd))

        scored.sort(key=lambda x: x[1], reverse=True)

        # ── Write detailed log ──
        _write_smart_dj_log(seed, scored, limit)

        # Weighted randomness: take top 2x limit, shuffle, then filter
        import random
        pool = scored[: min(len(scored), limit * 2)]
        random.shuffle(pool)

        # Apply artist + album diversity caps (post-shuffle)
        result = []
        last_artists = []
        last_albums = []
        for s, score, bd in pool:
            artist = (s.get("artist") or "").strip().lower()
            album = (s.get("album") or "").strip().lower()

            # Artist caps
            recent_a = [a for a in last_artists[-30:] if a]
            if recent_a and recent_a[-2:] == [artist, artist]:
                continue  # hard block: 3+ same artist consecutively
            if len(result) >= 10 and artist:
                pct_a = recent_a.count(artist) / max(1, len(recent_a))
                if pct_a > 0.2:
                    continue  # soft cap: artist >20% of last 30

            # Album caps (same rules as artist)
            recent_al = [a for a in last_albums[-30:] if a]
            if recent_al and recent_al[-2:] == [album, album]:
                continue
            if len(result) >= 10 and album:
                pct_al = recent_al.count(album) / max(1, len(recent_al))
                if pct_al > 0.2:
                    continue

            result.append(s)
            last_artists.append(artist)
            last_albums.append(album)
            if len(result) >= limit:
                break

        return result
    finally:
        conn.close()


# ── Genre Moods ──────────────────────────────────────────────────────

def get_genre_moods() -> list[dict]:
    """Return genres ordered by play-count weight (only songs with plays count)."""
    _load_genre_map()
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT genre, COUNT(*) as weight "
            "FROM songs WHERE genre IS NOT NULL AND genre != '' AND play_count > 0 "
            "GROUP BY genre ORDER BY weight DESC"
        ).fetchall()
        return [{"genre": r[0], "weight": r[1]} for r in rows]
    finally:
        conn.close()


def get_genre_moods_detailed() -> list[dict]:
    """Return clustered genre moods with similar genres.

    Algorithm:
    1. Extract all genre tags from all songs (split on comma)
    2. Normalize via EveryNoise lookup (jpop -> j-pop)
    3. Weight each genre by song count
    4. Combine close genres using connected components (distance < 1500)
    5. For each Mood: display_name = highest-weighted genre,
       similar_genres = union of all genres within 1500 of any genre in component
    """
    _load_genre_map()
    conn = _connect()
    try:
        # 1. Get all songs and extract genre tags
        rows = conn.execute(
            "SELECT DISTINCT genre FROM songs WHERE genre IS NOT NULL AND genre != ''"
        ).fetchall()
        if not rows:
            return []

        # 2. Extract and normalize genres from compound tags
        # Build: normalized_name -> {weight, everynoise_name, original_names}
        genre_data: dict[str, dict] = {}  # normalized key -> data

        for (raw_genre,) in rows:
            # Split compound genres on comma
            parts = [p.strip() for p in raw_genre.split(",")]
            for part in parts:
                if not part:
                    continue
                # Normalize to lowercase for lookup
                part_lower = part.lower()
                # Look up in EveryNoise for canonical name
                everynoise_name = part_lower if part_lower in _GENRE_COORDS else None
                # Use EveryNoise name if available, otherwise use lowercase version
                key = everynoise_name if everynoise_name else part_lower
                display_name = everynoise_name.title() if everynoise_name else part

                if key not in genre_data:
                    genre_data[key] = {
                        "weight": 0,
                        "everynoise_name": everynoise_name or part_lower,
                        "display_name": display_name,
                        "original_names": set(),
                    }
                genre_data[key]["weight"] += 1
                genre_data[key]["original_names"].add(part)

        if not genre_data:
            return []

        # 3. Build adjacency graph using EveryNoise coordinates
        # Only genres with EveryNoise coords can be connected
        DISTANCE_THRESHOLD = 30.0

        # Build graph: genre_key -> set of connected genre_keys
        graph: dict[str, set[str]] = {k: set() for k in genre_data}

        # Get list of genres that have EveryNoise coordinates
        genres_with_coords = [
            k for k, v in genre_data.items()
            if v["everynoise_name"] in _GENRE_COORDS
        ]

        # Build adjacency
        for i, g1 in enumerate(genres_with_coords):
            coord1 = _GENRE_COORDS[genre_data[g1]["everynoise_name"]]
            for g2 in genres_with_coords[i+1:]:
                coord2 = _GENRE_COORDS[genre_data[g2]["everynoise_name"]]
                dist = ((coord1[0] - coord2[0]) ** 2 + (coord1[1] - coord2[1]) ** 2) ** 0.5
                if dist < DISTANCE_THRESHOLD:
                    graph[g1].add(g2)
                    graph[g2].add(g1)

        # 4. Find connected components using BFS
        visited: set[str] = set()
        components: list[set[str]] = []

        for start in genre_data:
            if start in visited:
                continue
            component = set()
            queue = [start]
            while queue:
                node = queue.pop(0)
                if node in visited:
                    continue
                visited.add(node)
                component.add(node)
                for neighbor in graph[node]:
                    if neighbor not in visited:
                        queue.append(neighbor)
            if component:
                components.append(component)

        # 5. For non-EveryNoise genres, each becomes its own component
        for k in genre_data:
            if k not in visited:
                components.append({k})

        # 6. Build Moods from components
        moods = []
        for comp in components:
            # combined weight = sum of all weights in component
            total_weight = sum(genre_data[k]["weight"] for k in comp)
            # display name = highest weighted genre's display name
            primary_key = max(comp, key=lambda k: genre_data[k]["weight"])
            display_name = genre_data[primary_key]["display_name"]

            # combined genres = all other genres in this component (excluding primary)
            combined_genres = [
                genre_data[k]["display_name"]
                for k in comp
                if k != primary_key
            ]

            # similar genres = union of all genres within 1500 of any genre in component
            # filtered to only include genres that exist in user's library
            similar_set: set[str] = set()
            for k in comp:
                if genre_data[k]["everynoise_name"] not in _GENRE_COORDS:
                    continue
                coord = _GENRE_COORDS[genre_data[k]["everynoise_name"]]
                for other_k, other_data in genre_data.items():
                    if other_data["everynoise_name"] not in _GENRE_COORDS:
                        continue
                    if other_k in comp:
                        continue
                    other_coord = _GENRE_COORDS[other_data["everynoise_name"]]
                    dist = ((coord[0] - other_coord[0]) ** 2 + (coord[1] - other_coord[1]) ** 2) ** 0.5
                    if dist < DISTANCE_THRESHOLD:
                        similar_set.add(other_data["display_name"])

            moods.append({
                "genre": display_name,
                "weight": total_weight,
                "combinedGenres": combined_genres,
                "similarGenres": list(similar_set)[:6],
            })

        # 7. Sort by combined weight, take top 16
        moods.sort(key=lambda m: m["weight"], reverse=True)
        return moods[:16]

    finally:
        conn.close()


def get_genre_songs(genre: str) -> list[dict]:
    """Return songs containing a genre tag (case-insensitive partial match), ordered by play_count.

    Handles compound genres like 'j-pop, rock' - matches if genre appears anywhere in the tag.
    """
    conn = _connect()
    try:
        # Match if the genre appears as a tag (whole word in comma-separated list)
        # Use LIKE pattern that matches at word boundaries
        pattern = "%" + genre.lower() + "%"
        rows = conn.execute(
            "SELECT id, title, artist, album, genre, duration_ms, play_count, "
            "file_path, cover_art_path, rating, bpm, key_signature, skip_count, last_played "
            "FROM songs WHERE LOWER(genre) LIKE ? ORDER BY play_count DESC",
            (pattern,),
        ).fetchall()
        return [_row_to_dict(r) for r in rows]
    finally:
        conn.close()


def get_smart_dj_by_genre(genre: str, exclude_ids: list[int] | None = None, limit: int = 30) -> list[dict]:
    """Genre-weighted Smart DJ: picks random seed from genre songs, scores with
    boosted genre weight (+6 same, -6 mismatch, +2 similar genre via EveryNoise map)."""
    _load_genre_map()
    songs = get_genre_songs(genre)
    if not songs:
        return []
    import random
    seed = random.choice(songs)
    exclude = set(exclude_ids or [])
    exclude.add(seed["id"])

    conn = _connect()
    try:
        all_rows = conn.execute(
            "SELECT id, title, artist, album, genre, bpm, key_signature, "
            "play_count, skip_count, rating, last_played, cover_art_path, "
            "duration_ms, file_path "
            "FROM songs WHERE file_path != '' AND id != ? "
            "AND exclude_from_smart_dj = 0",
            (seed["id"],),
        ).fetchall()

        # Build user_genres set for similar-genre lookup
        all_genres_rows = conn.execute(
            "SELECT DISTINCT genre FROM songs WHERE genre IS NOT NULL AND genre != '' AND play_count > 0"
        ).fetchall()
        user_genres = {r[0] for r in all_genres_rows}
        similar_set = set(_find_similar_genres(genre, user_genres, k=6))

        now_ts = time.time()
        scored = []

        for row in all_rows:
            s = dict(row)
            bd = {"genre": 0, "bpm": 0, "key": 0, "recent": 0, "artist": 0, "album": 0, "plays": 0, "rating": 0, "skip": 0}
            if s["id"] in exclude:
                continue
            score = 0.0

            # Genre match — boosted weights for genre mood
            seed_genres = set(g.strip().lower() for g in (seed.get("genre") or "").replace(";", ",").split(",") if g.strip())
            s_genres = set(g.strip().lower() for g in (s.get("genre") or "").replace(";", ",").split(",") if g.strip())
            if seed_genres and s_genres:
                if seed_genres & s_genres:
                    score += 6; bd["genre"] = 6
                else:
                    score -= 6; bd["genre"] = -6
            # Similar genre bonus
            if s_genres and similar_set:
                s_gen_lower = {g.strip().lower() for g in s.get("genre", "").replace(";", ",").split(",") if g.strip()}
                if s_gen_lower & similar_set:
                    score += 2; bd["genre"] += 2

            # Other tags match bonus (+1 if any other_tags tokens overlap)
            seed_other = set(t.strip().lower() for t in (seed.get("other_tags") or "").split(",") if t.strip())
            s_other = set(t.strip().lower() for t in (s.get("other_tags") or "").split(",") if t.strip())
            if seed_other and s_other and (seed_other & s_other):
                score += 1; bd["genre"] += 1

            # BPM proximity
            s_bpm = s.get("bpm")
            seed_bpm = seed.get("bpm")
            if s_bpm and seed_bpm and s_bpm > 0 and seed_bpm > 0:
                diff = abs(s_bpm - seed_bpm) / seed_bpm
                if diff < 0.1:
                    score += 3; bd["bpm"] = 3
                elif diff < 0.2:
                    score += 1; bd["bpm"] = 1

            # Key matching
            s_key = s.get("key_signature")
            seed_key = seed.get("key_signature")
            if s_key and seed_key and s_key.strip() and seed_key.strip():
                dist = _key_distance(s_key, seed_key)
                if dist == 0:
                    score += 2; bd["key"] = 2
                elif dist == 1:
                    score += 1; bd["key"] = 1

            # Recently played
            if s.get("last_played"):
                try:
                    if seed_genres and s_genres and (seed_genres & s_genres):
                        import datetime as dt
                        lp = dt.datetime.fromisoformat(s["last_played"])
                        age_h = (now_ts - lp.timestamp()) / 3600
                        if age_h < 4:
                            score += 2; bd["recent"] = 2
                except (ValueError, OSError):
                    pass

            # Different artist
            if s.get("artist") and seed.get("artist") and s["artist"].strip().lower() != seed["artist"].strip().lower():
                score += 1; bd["artist"] = 1

            # Same album
            if s.get("album") and seed.get("album") and s["album"].strip().lower() == seed["album"].strip().lower():
                score += 1; bd["album"] = 1

            # Play count
            pc = s.get("play_count") or 0
            v = min(2.0, pc * 0.1)
            score += v; bd["plays"] = round(v, 1)

            # Rating
            rt = s.get("rating") or 0
            if rt == 2:
                v2 = 1.0
            elif rt == 1:
                v2 = -0.5
            else:
                v2 = 0
            score += v2; bd["rating"] = round(v2, 1)

            # Skip count
            sk = s.get("skip_count") or 0
            v3 = sk * 0.5
            score -= v3; bd["skip"] = -round(v3, 1)

            scored.append((s, score, bd))

        scored.sort(key=lambda x: x[1], reverse=True)

        # Weighted randomness: top 2x limit, shuffle
        pool = scored[: min(len(scored), limit * 2)]
        random.shuffle(pool)

        # Apply diversity caps
        result = []
        last_artists = []
        last_albums = []
        for s, score, bd in pool:
            artist = (s.get("artist") or "").strip().lower()
            album = (s.get("album") or "").strip().lower()

            recent_a = [a for a in last_artists[-30:] if a]
            if recent_a and recent_a[-2:] == [artist, artist]:
                continue
            if len(result) >= 10 and artist:
                pct_a = recent_a.count(artist) / max(1, len(recent_a))
                if pct_a > 0.2:
                    continue

            recent_al = [a for a in last_albums[-30:] if a]
            if recent_al and recent_al[-2:] == [album, album]:
                continue
            if len(result) >= 10 and album:
                pct_al = recent_al.count(album) / max(1, len(recent_al))
                if pct_al > 0.2:
                    continue

            result.append(s)
            last_artists.append(artist)
            last_albums.append(album)
            if len(result) >= limit:
                break

        return result
    finally:
        conn.close()


# ── Folder Management ──

def get_library_folders() -> list[dict]:
    """Return distinct folders with song count and total duration."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT file_path, count(*) as count, sum(duration_ms) as duration "
            "FROM songs WHERE file_path != '' GROUP BY file_path"
        ).fetchall()
        folders: dict = {}
        for r in rows:
            dir_path = str(Path(r["file_path"]).parent)
            if dir_path not in folders:
                folders[dir_path] = {"folder": dir_path, "count": 0, "total_duration_ms": 0}
            folders[dir_path]["count"] += r["count"]
            folders[dir_path]["total_duration_ms"] += r["duration"] or 0
        result = sorted(folders.values(), key=lambda f: f["folder"].lower())
        logger.info("[Library] get_library_folders: %d folders from %d song paths",
                    len(result), len(rows))
        return result
    finally:
        conn.close()


def _purge_song_deps(conn, song_ids):
    """Delete dependent rows (lyrics, enhancement_queue) for the given song IDs."""
    if not song_ids:
        return
    placeholders = ",".join("?" for _ in song_ids)
    conn.execute(f"DELETE FROM lyrics WHERE song_id IN ({placeholders})", song_ids)
    conn.execute(f"DELETE FROM enhancement_queue WHERE song_id IN ({placeholders})", song_ids)
    conn.execute(f"DELETE FROM play_events WHERE song_id IN ({placeholders})", song_ids)


def _vacuum_mbids(conn):
    """Remove MBID cache entries for artists/albums with no remaining songs."""
    conn.execute(
        "DELETE FROM album_mbids WHERE NOT EXISTS "
        "(SELECT 1 FROM songs WHERE songs.artist = album_mbids.artist "
        "AND songs.album = album_mbids.album)"
    )
    conn.execute(
        "DELETE FROM artist_mbids WHERE NOT EXISTS "
        "(SELECT 1 FROM songs WHERE songs.artist = artist_mbids.artist)"
    )


def remove_folder_songs(folder_path: str) -> int:
    """Delete all songs whose file_path starts with folder_path. Returns count."""
    pattern = folder_path.rstrip("/") + "/%"
    exact = folder_path.rstrip("/")
    conn = _connect()
    try:
        ids = [r["id"] for r in conn.execute(
            "SELECT id FROM songs WHERE file_path LIKE ? OR file_path = ?",
            (pattern, exact),
        ).fetchall()]
        _purge_song_deps(conn, ids)
        cur = conn.execute(
            "DELETE FROM songs WHERE file_path LIKE ? OR file_path = ?",
            (pattern, exact),
        )
        _vacuum_mbids(conn)
        conn.commit()
        logger.info("[Library] Removed %d songs from folder: %s", cur.rowcount, folder_path)
        return cur.rowcount
    finally:
        conn.close()


def purge_orphaned_songs(roots: list[str]) -> int:
    """Delete songs whose file_path does not start with any of the given root
    folders. If roots is empty, delete ALL songs."""
    conn = _connect()
    try:
        if not roots:
            ids = [r["id"] for r in conn.execute("SELECT id FROM songs").fetchall()]
            _purge_song_deps(conn, ids)
            cur = conn.execute("DELETE FROM songs")
            _vacuum_mbids(conn)
            conn.commit()
            logger.info("[Library] Purged %d songs (no managed folders)", cur.rowcount)
            return cur.rowcount

        conditions = " OR ".join(["file_path LIKE ?" for _ in roots])
        params = [r.rstrip("/") + "/%" for r in roots]
        ids = [r["id"] for r in conn.execute(
            f"SELECT id FROM songs WHERE NOT ({conditions})", params
        ).fetchall()]
        _purge_song_deps(conn, ids)
        cur = conn.execute(
            f"DELETE FROM songs WHERE NOT ({conditions})",
            params,
        )
        _vacuum_mbids(conn)
        conn.commit()
        logger.info("[Library] Purged %d orphaned songs", cur.rowcount)
        return cur.rowcount
    finally:
        conn.close()



