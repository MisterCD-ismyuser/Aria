"""Read CD-Text from an audio CD through libcdio."""

from __future__ import annotations

import ctypes
import ctypes.util
import os
from pathlib import Path
from typing import Optional

# cdtext_field_t
CDTEXT_FIELD_TITLE = 0
CDTEXT_FIELD_PERFORMER = 1

DRIVER_UNKNOWN = 0


def _library_candidates() -> list[str]:
    candidates: list[str] = []
    env_path = os.environ.get("LIBCDIO_PATH", "")
    if env_path:
        candidates.append(env_path)
    appdir = os.environ.get("APPDIR", "")
    if appdir:
        for name in ("libcdio.so.19", "libcdio.so"):
            candidates.append(str(Path(appdir) / "usr" / "lib" / name))
            candidates.append(str(Path(appdir) / name))
    found = ctypes.util.find_library("cdio")
    if found:
        candidates.append(found)
    candidates.extend(["libcdio.so.19", "libcdio.so"])
    return candidates


def _load_library():
    for candidate in _library_candidates():
        try:
            lib = ctypes.CDLL(candidate)
            lib.cdio_open.argtypes = [ctypes.c_char_p, ctypes.c_int]
            lib.cdio_open.restype = ctypes.c_void_p
            lib.cdio_get_cdtext.argtypes = [ctypes.c_void_p]
            lib.cdio_get_cdtext.restype = ctypes.c_void_p
            lib.cdio_destroy.argtypes = [ctypes.c_void_p]
            lib.cdio_destroy.restype = None
            lib.cdio_get_num_tracks.argtypes = [ctypes.c_void_p]
            lib.cdio_get_num_tracks.restype = ctypes.c_int
            lib.cdtext_get_const.argtypes = [
                ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
            ]
            lib.cdtext_get_const.restype = ctypes.c_char_p
            return lib
        except (OSError, AttributeError):
            continue
    return None


def _text(lib, cdtext, field: int, track: int) -> str:
    try:
        value = lib.cdtext_get_const(cdtext, field, track)
        if not value:
            return ""
        return value.decode("utf-8", errors="replace").strip()
    except Exception:
        return ""


def read_cdtext(device: str, tracks: list[dict] | None = None) -> dict:
    """Return {'album','artist','tracks': {number: {title, artist}}}.

    Missing/unsupported CD-Text returns an empty dict. The libcdio call can
    be slow on some drives; callers should run it off the Qt main thread.
    """
    lib = _load_library()
    if lib is None or not device:
        return {}
    handle = None
    try:
        handle = lib.cdio_open(str(device).encode("utf-8"), DRIVER_UNKNOWN)
        if not handle:
            return {}
        cdtext = lib.cdio_get_cdtext(handle)
        if not cdtext:
            return {}
        album = _text(lib, cdtext, CDTEXT_FIELD_TITLE, 0)
        artist = _text(lib, cdtext, CDTEXT_FIELD_PERFORMER, 0)
        track_numbers: list[int] = []
        for track in tracks or []:
            try:
                track_numbers.append(int(track.get("number") or 0))
            except (TypeError, ValueError):
                continue
        if not track_numbers:
            try:
                count = int(lib.cdio_get_num_tracks(handle))
            except Exception:
                count = 0
            track_numbers = list(range(1, count + 1)) if count > 0 else []
        result_tracks: dict[str, dict] = {}
        for number in track_numbers:
            if number <= 0:
                continue
            title = _text(lib, cdtext, CDTEXT_FIELD_TITLE, number)
            performer = _text(lib, cdtext, CDTEXT_FIELD_PERFORMER, number)
            if title or performer:
                result_tracks[str(number)] = {
                    "title": title,
                    "artist": performer,
                }
        if not artist:
            artist = next(
                (t.get("artist", "") for t in result_tracks.values() if t.get("artist")),
                "",
            )
        if not album and not artist and not result_tracks:
            return {}
        return {"album": album, "artist": artist, "tracks": result_tracks}
    except Exception as exc:
        print(f"[CD] CD-Text read failed: {exc}")
        return {}
    finally:
        if handle:
            try:
                lib.cdio_destroy(handle)
            except Exception:
                pass


def merge_cdtext(result: Optional[dict], text: Optional[dict]) -> dict:
    """Fill missing MusicBrainz fields from CD-Text (MB wins)."""
    out = dict(result or {})
    if not text:
        return out
    changed = False
    if not out.get("album") and text.get("album"):
        out["album"] = text["album"]
        changed = True
    if not out.get("artist") and text.get("artist"):
        out["artist"] = text["artist"]
        out["album_artist"] = out.get("album_artist") or text["artist"]
        changed = True
    tracks = out.get("tracks")
    if not isinstance(tracks, dict):
        tracks = {}
    for number, info in (text.get("tracks") or {}).items():
        if not isinstance(info, dict):
            continue
        current = tracks.get(number)
        if not isinstance(current, dict):
            current = {}
        title = str(current.get("title") or info.get("title") or "")
        artist = str(current.get("artist") or info.get("artist") or "")
        if not title and not artist:
            continue
        tracks[number] = {
            "title": title,
            "artist": artist,
            "duration_ms": int(current.get("duration_ms") or 0),
        }
        changed = True
    if tracks:
        out["tracks"] = tracks
    if changed:
        out["found"] = True
        out["source"] = "cdtext" if not out.get("mbid") else "musicbrainz+cdtext"
    return out
