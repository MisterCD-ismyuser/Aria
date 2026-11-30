"""Audio file-association helpers.

The extension/MIME map is the single source of truth for both the runtime
desktop entry and the entry built into the AppImage. Keep the lists here in
sync with the formats Aria can actually play.
"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path
from urllib.parse import unquote, urlparse

# Formats the library importer/player accepts.
AUDIO_EXTENSIONS: set[str] = {
    ".mp3", ".flac", ".wav", ".ogg", ".oga", ".m4a", ".aac",
    ".wma", ".opus", ".aiff", ".aif", ".ape", ".m4b",
    ".tta", ".tak", ".wv", ".mka", ".w64", ".caf",
    ".mp1", ".mp2", ".spx", ".dsf",
}

# Every MIME type a file manager may report for each extension. Both the
# canonical name and common aliases are registered so associations work
# across desktops with different shared-mime-info versions.
MIME_BY_EXT: dict[str, tuple[str, ...]] = {
    ".mp3": ("audio/mpeg", "audio/mp3"),
    ".flac": ("audio/flac", "audio/x-flac"),
    ".wav": ("audio/wav", "audio/x-wav", "audio/vnd.wave"),
    ".ogg": ("audio/ogg", "application/ogg", "audio/vorbis"),
    ".oga": ("audio/ogg", "application/ogg", "audio/vorbis"),
    ".opus": ("audio/opus", "audio/ogg"),
    ".m4a": ("audio/mp4", "audio/x-m4a", "audio/m4a"),
    ".m4b": ("audio/mp4", "audio/x-m4a", "audio/m4a"),
    ".aac": ("audio/aac", "audio/x-aac"),
    ".wma": ("audio/x-ms-wma",),
    ".aiff": ("audio/aiff", "audio/x-aiff"),
    ".aif": ("audio/aiff", "audio/x-aiff"),
    ".ape": ("audio/ape", "audio/x-ape"),
    ".tta": ("audio/tta", "audio/x-tta"),
    ".tak": ("audio/tak", "audio/x-tak"),
    ".wv": ("audio/wavpack", "audio/x-wavpack"),
    ".mka": ("audio/x-matroska", "audio/matroska"),
    ".w64": ("audio/x-w64", "audio/w64"),
    ".caf": ("audio/x-caf", "audio/caf"),
    ".mp1": ("audio/mpeg",),
    ".mp2": ("audio/mpeg",),
    ".spx": ("audio/ogg", "audio/x-speex"),
    ".dsf": ("audio/x-dsf", "audio/dsf"),
}

DESKTOP_FILE_NAME = "aria.desktop"


def _all_mime_types() -> tuple[str, ...]:
    mimes: set[str] = set()
    for values in MIME_BY_EXT.values():
        mimes.update(values)
    return tuple(sorted(mimes))


ALL_MIME_TYPES: tuple[str, ...] = _all_mime_types()


def desktop_mime_types() -> str:
    """Return the semicolon-terminated MimeType= value for a .desktop file."""
    return ";".join(ALL_MIME_TYPES) + ";"


def is_supported_audio(path: str | os.PathLike[str]) -> bool:
    return Path(path).suffix.lower() in AUDIO_EXTENSIONS


def _path_from_argument(arg: str) -> str:
    """Convert a command-line argument or file URL into a local path."""
    parsed = urlparse(arg)
    if parsed.scheme == "file":
        if parsed.netloc and parsed.netloc not in ("", "localhost"):
            return ""
        return unquote(parsed.path)
    return arg


def open_paths_from_argv(argv: list[str]) -> list[str]:
    """Extract local file paths from a launch command line.

    Supports plain paths, relative paths, file:// URLs, multiple files, and a
    conventional ``--`` separator. Qt/Chromium-style option flags are ignored.
    """
    paths: list[str] = []
    after_separator = False
    for raw in argv[1:]:
        if not raw:
            continue
        if raw == "--":
            after_separator = True
            continue
        if not after_separator and raw.startswith("-") and not Path(raw).exists():
            continue
        value = _path_from_argument(raw)
        if not value:
            continue
        # Ignore option values (e.g. Qt's "-platform xcb") while still passing
        # unsupported-but-real files through so the backend can report them.
        if not raw.startswith("file:"):
            if not Path(value).exists() and Path(value).suffix.lower() not in AUDIO_EXTENSIONS:
                continue
        try:
            path = Path(value).expanduser()
            if not path.is_absolute():
                path = Path.cwd() / path
            paths.append(str(path.resolve(strict=False)))
        except Exception:
            continue
    return paths


def _run(command: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        command,
        capture_output=True,
        text=True,
        timeout=10,
        env={**os.environ, "LC_ALL": "C"},
    )


def get_default_audio_handler(mime: str = "audio/mpeg") -> str:
    """Return the desktop file currently handling an audio MIME type."""
    if shutil.which("gio"):
        try:
            result = _run(["gio", "mime", mime])
            if result.returncode == 0:
                for line in (result.stdout or "").splitlines():
                    if line.startswith("Default application") and ":" in line:
                        return line.rsplit(":", 1)[1].strip()
        except Exception:
            pass
    if shutil.which("xdg-mime"):
        try:
            result = _run(["xdg-mime", "query", "default", mime])
            if result.returncode == 0:
                return (result.stdout or "").strip()
        except Exception:
            pass
    return ""


def set_default_audio_player() -> dict:
    """Register Aria as the default handler for supported audio MIME types.

    Returns JSON-safe status. This is only called from an explicit user
    action; startup never steals file associations.
    """
    wrote = False
    xdg_mime = shutil.which("xdg-mime")
    if xdg_mime:
        try:
            result = _run([xdg_mime, "default", DESKTOP_FILE_NAME, *ALL_MIME_TYPES])
            wrote = wrote or result.returncode == 0
        except Exception:
            pass

    gio = shutil.which("gio")
    if gio:
        failures = 0
        for mime in ALL_MIME_TYPES:
            try:
                result = _run([gio, "mime", mime, DESKTOP_FILE_NAME])
                if result.returncode != 0:
                    failures += 1
            except Exception:
                failures += 1
        if failures == 0:
            wrote = True

    status = association_status()
    if status["is_default"]:
        return {
            "ok": True,
            "handler": DESKTOP_FILE_NAME,
            "is_default": True,
        }
    if wrote:
        return {
            "ok": False,
            "handler": status["handler"],
            "is_default": False,
            "error": (
                f"Wrote the association, but the desktop still reports "
                f"{status['handler'] or 'another application'} as the default."
            ),
        }
    if not xdg_mime and not gio:
        return {"ok": False, "error": "xdg-mime and gio are unavailable."}
    return {"ok": False, "error": "Could not set all audio associations."}


def association_status() -> dict:
    handler = get_default_audio_handler("audio/mpeg") or get_default_audio_handler("audio/mp3")
    return {
        "handler": handler,
        "is_default": handler == DESKTOP_FILE_NAME,
        "desktop_file": DESKTOP_FILE_NAME,
    }
