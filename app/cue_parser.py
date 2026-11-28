"""CUE sheet parser for audiobook chapter detection.

Parses CUE files to extract chapter titles and timestamps.
Used alongside MP3/FLAC files that have a .cue sidecar.
"""

import re
import logging
from pathlib import Path

logger = logging.getLogger(__name__)


def _parse_index(index_str: str) -> int:
    """Convert MM:SS:FF (CD frame timing) to milliseconds.

    CUE frame timing: FF is 1/75th of a second (CD sector).
    """
    parts = index_str.strip().split(":")
    if len(parts) != 3:
        return 0
    try:
        minutes = int(parts[0])
        seconds = int(parts[1])
        frames = int(parts[2])
        return (minutes * 60 + seconds) * 1000 + int(frames * 1000 / 75)
    except (ValueError, IndexError):
        return 0


def parse_cue_file(cue_path: str | Path) -> dict | None:
    """Parse a CUE sheet file and return chapter information.

    Returns:
        {
            "title": str,           # Album/book title
            "performer": str,       # Artist/author
            "chapters": [
                {
                    "chapter_num": int,
                    "title": str,
                    "start_ms": int,
                    "file_path": str,  # audio file path (resolved)
                },
                ...
            ]
        }
        or None if parsing fails.
    """
    cue_path = Path(cue_path)
    if not cue_path.is_file():
        return None

    try:
        # Try UTF-8 first, then latin-1
        try:
            text = cue_path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            text = cue_path.read_text(encoding="latin-1")
    except Exception as e:
        logger.warning("[CUE] Failed to read %s: %s", cue_path, e)
        return None

    title = ""
    performer = ""
    current_file = ""
    tracks = []
    current_track = None

    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue

        # TITLE (global or track-level)
        m = re.match(r'^TITLE\s+"(.+)"', line, re.IGNORECASE)
        if m:
            if current_track is None:
                title = m.group(1)
            else:
                current_track["title"] = m.group(1)
            continue

        # PERFORMER (global or track-level)
        m = re.match(r'^PERFORMER\s+"(.+)"', line, re.IGNORECASE)
        if m:
            if current_track is None:
                performer = m.group(1)
            else:
                current_track["performer"] = m.group(1)
            continue

        # FILE
        m = re.match(r'^FILE\s+"(.+)"\s+\w+', line, re.IGNORECASE)
        if m:
            current_file = m.group(1)
            continue

        # TRACK
        m = re.match(r'^TRACK\s+(\d+)\s+(\w+)', line, re.IGNORECASE)
        if m:
            if current_track:
                tracks.append(current_track)
            current_track = {
                "chapter_num": int(m.group(1)),
                "title": "",
                "start_ms": 0,
                "file_path": current_file,
                "performer": "",
            }
            continue

        # INDEX 01 (start time)
        m = re.match(r'^INDEX\s+01\s+(\d+:\d+:\d+)', line, re.IGNORECASE)
        if m and current_track:
            current_track["start_ms"] = _parse_index(m.group(1))
            continue

    # Don't forget the last track
    if current_track:
        tracks.append(current_track)

    if not tracks:
        return None

    # Resolve file paths relative to the CUE file's directory
    cue_dir = cue_path.parent
    for track in tracks:
        if track["file_path"]:
            track["file_path"] = str(cue_dir / track["file_path"])

    return {
        "title": title,
        "performer": performer,
        "chapters": tracks,
    }


def find_cue_for_file(audio_path: str | Path) -> Path | None:
    """Find a CUE file that matches the given audio file.

    Looks for:
    1. Same name as audio file but .cue extension
    2. Any .cue file in the same directory
    """
    audio_path = Path(audio_path)
    if not audio_path.is_file():
        return None

    # 1. Check for same-name .cue file
    cue_same_name = audio_path.with_suffix(".cue")
    if cue_same_name.is_file():
        return cue_same_name

    # 2. Check for any .cue file in the directory
    cue_files = list(audio_path.parent.glob("*.cue"))
    if len(cue_files) == 1:
        return cue_files[0]

    return None
