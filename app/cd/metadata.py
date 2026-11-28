"""MusicBrainz metadata lookup for audio CDs by Disc ID."""

from __future__ import annotations

import json
import logging
import urllib.error
import urllib.parse
import urllib.request

from app import __version__
from app.metadata import (
    _BACKOFF_SECONDS,
    _MAX_RETRIES,
    _RATE_LIMIT_MB,
    _is_source_unavailable,
    _lookup_musicbrainz,
    _mark_result,
    _wait_for_source,
)

logger = logging.getLogger(__name__)

_DISCID_URL = "https://musicbrainz.org/ws/2/discid/{disc_id}"
_COVER_URL = "https://coverartarchive.org/release/{mbid}/front"

# Successful lookups (including "not found") are cached for this app session.
_disc_cache: dict[str, dict] = {}


def _artist_credit(credits) -> str:
    if not isinstance(credits, list):
        return ""
    parts: list[str] = []
    for credit in credits:
        if not isinstance(credit, dict):
            continue
        name = str(credit.get("name") or "")
        if not name:
            artist = credit.get("artist")
            if isinstance(artist, dict):
                name = str(artist.get("name") or "")
        if name:
            parts.append(name)
        parts.append(str(credit.get("joinphrase") or ""))
    return "".join(parts).strip()


def _track_number(track: dict, fallback: int) -> int:
    raw = str(track.get("number") or track.get("position") or fallback)
    try:
        return int(raw.split("/", 1)[0])
    except ValueError:
        return fallback


def _choose_medium(release: dict, disc_id: str, track_count: int):
    media = release.get("media")
    if not isinstance(media, list) or not media:
        return None
    for medium in media:
        for disc in medium.get("discs") or []:
            if isinstance(disc, dict) and disc.get("id") == disc_id:
                return medium
    for medium in media:
        if medium.get("track-count") == track_count:
            return medium
    return media[0]


def _parse_release(disc_id: str, releases: list, track_count: int) -> dict:
    release = None
    medium = None
    for candidate in releases:
        if not isinstance(candidate, dict):
            continue
        found = _choose_medium(candidate, disc_id, track_count)
        if found is not None and (
            release is None
            or any(
                isinstance(d, dict) and d.get("id") == disc_id
                for d in (found.get("discs") or [])
            )
        ):
            release = candidate
            medium = found
            if any(
                isinstance(d, dict) and d.get("id") == disc_id
                for d in (found.get("discs") or [])
            ):
                break

    if release is None:
        release = next((r for r in releases if isinstance(r, dict)), None)
    if release is None:
        return {"ok": True, "found": False, "disc_id": disc_id}

    if medium is None:
        medium = _choose_medium(release, disc_id, track_count) or {}

    artist = _artist_credit(release.get("artist-credit"))
    mbid = str(release.get("id") or "")
    date = str(release.get("date") or "")
    cover_archive = release.get("cover-art-archive")
    has_front = bool(
        isinstance(cover_archive, dict) and cover_archive.get("front")
    )

    tracks: dict[str, dict] = {}
    for index, track in enumerate(medium.get("tracks") or [], start=1):
        if not isinstance(track, dict):
            continue
        number = _track_number(track, index)
        recording = track.get("recording")
        if not isinstance(recording, dict):
            recording = {}
        title = str(track.get("title") or recording.get("title") or "")
        track_artist = _artist_credit(track.get("artist-credit")) or artist
        length = track.get("length") or recording.get("length") or 0
        try:
            duration_ms = int(length)
        except (TypeError, ValueError):
            duration_ms = 0
        tracks[str(number)] = {
            "title": title,
            "artist": track_artist,
            "duration_ms": duration_ms,
        }

    return {
        "ok": True,
        "found": True,
        "disc_id": disc_id,
        "album": str(release.get("title") or ""),
        "artist": artist,
        "album_artist": artist,
        "year": date[:4] if date else "",
        "date": date,
        "mbid": mbid,
        "cover_url": _COVER_URL.format(mbid=mbid) if (mbid and has_front) else "",
        "track_count": len(tracks),
        "tracks": tracks,
        "release_count": len(releases),
    }


def _fetch_release_tracks(mbid: str) -> dict:
    if not mbid or _is_source_unavailable("mb"):
        return {}
    url = f"https://musicbrainz.org/ws/2/release/{urllib.parse.quote(mbid, safe='')}" \
          "?inc=recordings+artist-credits&fmt=json"
    data = None
    for attempt in range(_MAX_RETRIES):
        _wait_for_source("mb", _RATE_LIMIT_MB)
        try:
            request = urllib.request.Request(
                url,
                headers={"User-Agent": f"Aria/{__version__}", "Connection": "close"},
            )
            with urllib.request.urlopen(request, timeout=15) as response:
                data = json.loads(response.read().decode("utf-8"))
            _mark_result("mb", True)
            break
        except urllib.error.HTTPError as exc:
            if exc.code in (429, 503) and attempt < _MAX_RETRIES - 1:
                _mark_result("mb", False)
                import time
                time.sleep(_BACKOFF_SECONDS)
                continue
            return {}
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if attempt < _MAX_RETRIES - 1:
                import time
                time.sleep(_BACKOFF_SECONDS)
                continue
            return {}
    if not data:
        return {}
    media = data.get("media")
    if not isinstance(media, list) or not media:
        return {}
    medium = max(
        (m for m in media if isinstance(m, dict)),
        key=lambda m: int(m.get("track-count") or 0),
        default={},
    )
    release_artist = _artist_credit(data.get("artist-credit"))
    tracks: dict[str, dict] = {}
    for index, track in enumerate(medium.get("tracks") or [], start=1):
        if not isinstance(track, dict):
            continue
        number = _track_number(track, index)
        recording = track.get("recording")
        if not isinstance(recording, dict):
            recording = {}
        length = track.get("length") or recording.get("length") or 0
        try:
            duration_ms = int(length)
        except (TypeError, ValueError):
            duration_ms = 0
        tracks[str(number)] = {
            "title": str(track.get("title") or recording.get("title") or ""),
            "artist": _artist_credit(track.get("artist-credit")) or release_artist,
            "duration_ms": duration_ms,
        }
    return tracks


def lookup_release_by_name(artist: str, album: str, disc_id: str = "") -> dict:
    """Search MusicBrainz by CD-Text/MB names when the Disc ID has no match."""
    artist = str(artist or "").strip()
    album = str(album or "").strip()
    if not artist or not album or _is_source_unavailable("mb"):
        return {}
    release = _lookup_musicbrainz(artist, album)
    if not release:
        return {}
    mbid = str(release.get("mbid") or "")
    result = {
        "ok": True,
        "found": True,
        "disc_id": disc_id,
        "album": str(release.get("title") or album),
        "artist": str(release.get("artist") or artist),
        "album_artist": str(release.get("artist") or artist),
        "year": str(release.get("year") or ""),
        "date": str(release.get("year") or ""),
        "mbid": mbid,
        "cover_url": str(release.get("cover_url") or ""),
        "track_count": 0,
        "tracks": _fetch_release_tracks(mbid) if mbid else {},
        "release_count": 1,
        "source": "musicbrainz-name",
    }
    result["track_count"] = len(result["tracks"])
    return result


def merge_missing(base: dict | None, extra: dict | None) -> dict:
    """Fill empty fields in `base` from `extra`; existing values win."""
    out = dict(base or {})
    if not isinstance(extra, dict):
        return out
    for key in ("album", "artist", "album_artist", "year", "date", "mbid", "cover_url"):
        if not out.get(key) and extra.get(key):
            out[key] = extra[key]
    tracks = out.get("tracks") if isinstance(out.get("tracks"), dict) else {}
    for number, info in (extra.get("tracks") or {}).items():
        if not isinstance(info, dict):
            continue
        current = tracks.get(number)
        if not isinstance(current, dict):
            current = {}
        tracks[number] = {
            "title": current.get("title") or info.get("title") or "",
            "artist": current.get("artist") or info.get("artist") or "",
            "duration_ms": int(current.get("duration_ms") or info.get("duration_ms") or 0),
        }
    if tracks:
        out["tracks"] = tracks
    if extra.get("found"):
        out["found"] = True
    if not out.get("source") and extra.get("source"):
        out["source"] = extra["source"]
    return out


def lookup_disc_id(disc_id: str, track_count: int = 0) -> dict:
    """Look up a MusicBrainz release for a Disc ID.

    Runs in a background thread from the bridge because the shared MB
    rate-limiter may sleep between requests.
    """
    disc_id = str(disc_id or "").strip()
    if not disc_id:
        return {"ok": False, "error": "No Disc ID available."}
    if disc_id in _disc_cache:
        return _disc_cache[disc_id]
    if _is_source_unavailable("mb"):
        return {"ok": False, "error": "MusicBrainz is temporarily unavailable."}

    url = (
        _DISCID_URL.format(disc_id=urllib.parse.quote(disc_id, safe=""))
        + "?inc=recordings+artist-credits+release-groups+labels&fmt=json"
    )
    data = None
    for attempt in range(_MAX_RETRIES):
        _wait_for_source("mb", _RATE_LIMIT_MB)
        try:
            request = urllib.request.Request(
                url,
                headers={
                    "User-Agent": f"Aria/{__version__}",
                    "Connection": "close",
                },
            )
            with urllib.request.urlopen(request, timeout=15) as response:
                data = json.loads(response.read().decode("utf-8"))
            _mark_result("mb", True)
            break
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                _mark_result("mb", True)
                result = {"ok": True, "found": False, "disc_id": disc_id}
                _disc_cache[disc_id] = result
                return result
            if exc.code in (429, 503):
                _mark_result("mb", False)
                if attempt < _MAX_RETRIES - 1:
                    logger.warning(
                        "[CD] MusicBrainz rate-limited (HTTP %d), retrying in %ds",
                        exc.code,
                        int(_BACKOFF_SECONDS),
                    )
                    import time

                    time.sleep(_BACKOFF_SECONDS)
                    continue
                return {"ok": False, "error": "MusicBrainz is rate-limiting requests."}
            logger.warning("[CD] MusicBrainz lookup failed: HTTP %d %s", exc.code, exc.reason)
            return {"ok": False, "error": f"MusicBrainz returned HTTP {exc.code}."}
        except (urllib.error.URLError, TimeoutError, ConnectionError) as exc:
            if attempt < _MAX_RETRIES - 1:
                logger.warning(
                    "[CD] MusicBrainz network error (%s), retrying in %ds",
                    type(exc).__name__,
                    int(_BACKOFF_SECONDS),
                )
                import time

                time.sleep(_BACKOFF_SECONDS)
                continue
            return {"ok": False, "error": "Could not reach MusicBrainz."}
        except Exception as exc:
            logger.warning("[CD] MusicBrainz lookup failed: %s", exc)
            return {"ok": False, "error": str(exc)}

    if data is None:
        return {"ok": False, "error": "MusicBrainz lookup failed."}

    releases = data.get("releases")
    if not isinstance(releases, list) or not releases:
        result = {"ok": True, "found": False, "disc_id": disc_id}
        _disc_cache[disc_id] = result
        return result

    result = _parse_release(disc_id, releases, track_count)
    _disc_cache[disc_id] = result
    return result
