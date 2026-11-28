"""Resolve files opened from the desktop into playable queue entries.

Files already in the library are returned as normal library songs. Files
outside the library are returned as transient songs: they can be played for
the current session but are never inserted into the database or persisted in
the saved queue.
"""

from __future__ import annotations

import json
from pathlib import Path

from app.file_associations import AUDIO_EXTENSIONS
from app.library import _extract_metadata, get_song_by_path


def resolve_open_paths(paths: list[str]) -> str:
    songs: list[dict] = []
    errors: list[dict] = []
    seen: set[str] = set()

    for raw in paths or []:
        text = str(raw or "").strip()
        if not text or text in seen:
            continue
        seen.add(text)
        try:
            path = Path(text).expanduser()
            if not path.is_absolute():
                path = Path.cwd() / path
            path = path.resolve(strict=False)
        except Exception:
            errors.append({"path": text, "error": "Invalid path"})
            continue

        if not path.is_file():
            errors.append({"path": str(path), "error": "File not found"})
            continue
        if path.suffix.lower() not in AUDIO_EXTENSIONS:
            errors.append({"path": str(path), "error": "Unsupported audio format"})
            continue

        song = get_song_by_path(str(path))
        if song:
            songs.append(song)
            continue

        try:
            meta = _extract_metadata(path, detect_cover=False)
            songs.append({
                "id": 0,
                "file_path": str(path),
                "file_name": path.name,
                "format": path.suffix.lower().lstrip("."),
                "title": meta.get("title") or path.stem,
                "artist": meta.get("artist", ""),
                "album": meta.get("album", ""),
                "genre": meta.get("genre", ""),
                "year": meta.get("year"),
                "bpm": meta.get("bpm"),
                "key_signature": meta.get("key_signature", ""),
                "track_num": meta.get("track_num"),
                "duration_ms": meta.get("duration_ms", 0),
                "cover_art_path": meta.get("cover_art_path", ""),
                "transient": True,
            })
        except Exception as exc:
            errors.append({"path": str(path), "error": f"Could not read audio file: {exc}"})

    return json.dumps({"songs": songs, "errors": errors})
