"""Export a privacy-conscious troubleshooting bundle.

The zip contains system/runtime info, library counts, and capped recent logs.
It does not include audio files, lyrics content, or the library database.
"""

from __future__ import annotations

import json
import os
import platform
import re
import sqlite3
import sys
import time
import zipfile
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path

from app import __version__
from app.paths import (
    AUTO_TIME_VENV_DIR,
    BACKUPS_DIR,
    CONFIG_FILE,
    COVERS_DIR,
    DATA_DIR,
    DB_FILE,
    STATE_DIR,
)

_MAX_LOG_BYTES = 256 * 1024
_README = """Aria diagnostics bundle

This archive is intended for troubleshooting. It may contain:
- local file paths
- machine/distribution/session details
- recent application, media player, and worker logs
- library size/counts

It does NOT include audio files, lyrics content, cover images, or the library database.

Home paths, usernames, hostnames, and configured library roots are replaced
with placeholders (~, <user>, <host>, <library>) when possible. Review the
contents before sharing it publicly.
"""


def _config_paths() -> list[str]:
    """Absolute path values from config, longest first."""
    paths: list[str] = []

    def walk(value) -> None:
        if isinstance(value, dict):
            for item in value.values():
                walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)
        elif isinstance(value, str):
            text = value.strip()
            if text.startswith("/") and len(text) > 1 and not text.startswith("//"):
                paths.append(text)

    try:
        data = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
        walk(data)
    except Exception:
        pass
    return sorted(set(paths), key=len, reverse=True)


def _redactor() -> Callable[[str], str]:
    home = str(Path.home())
    username = Path.home().name
    hostname = platform.node()
    roots = _config_paths()
    username_re = re.compile(r"(?<![\w.-])" + re.escape(username) + r"(?![\w.-])") if username else None
    hostname_re = re.compile(r"(?<![\w.-])" + re.escape(hostname) + r"(?![\w.-])") if hostname else None

    def redact(text: str) -> str:
        if not text:
            return text
        for root in roots:
            text = text.replace(root, "<library>")
        text = text.replace(home, "~")
        if username_re:
            text = username_re.sub("<user>", text)
        if hostname_re:
            text = hostname_re.sub("<host>", text)
        return text

    return redact


def _sanitize_obj(value, redact):
    if isinstance(value, str):
        return redact(value)
    if isinstance(value, dict):
        return {redact(str(k)): _sanitize_obj(v, redact) for k, v in value.items()}
    if isinstance(value, list):
        return [_sanitize_obj(v, redact) for v in value]
    return value


def _safe_size(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 0


def _os_release() -> dict[str, str]:
    data: dict[str, str] = {}
    try:
        for line in Path("/etc/os-release").read_text(encoding="utf-8").splitlines():
            key, sep, value = line.partition("=")
            if sep and key in {"ID", "ID_LIKE", "VERSION_ID", "PRETTY_NAME"}:
                data[key] = value.strip().strip('"')
    except OSError:
        pass
    return data


def _qt_versions() -> dict[str, str]:
    versions: dict[str, str] = {}
    try:
        from PyQt6.QtCore import PYQT_VERSION_STR, QT_VERSION_STR
        versions["qt"] = str(QT_VERSION_STR)
        versions["pyqt"] = str(PYQT_VERSION_STR)
    except Exception:
        pass
    return versions


def _read_marker(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _runtime_info() -> dict:
    runtime_dir = DATA_DIR / "qt-runtime"
    failed = ""
    try:
        failed = runtime_dir.joinpath(".failed").read_text(encoding="utf-8").strip()
    except OSError:
        pass
    return {
        "appimage": os.environ.get("APPIMAGE", ""),
        "aria_gl_mode": os.environ.get("ARIA_GL_MODE", ""),
        "qt_runtime_version": _read_marker(runtime_dir / ".version"),
        "qt_gl_mode_marker": _read_marker(runtime_dir / ".gl_mode"),
        "qt_known_good": _read_marker(runtime_dir / ".known_good"),
        "qt_failed_versions": failed,
        "qt_crashed_marker": _read_marker(runtime_dir / ".crashed"),
        "auto_time_venv_present": AUTO_TIME_VENV_DIR.is_dir(),
    }


def _library_stats() -> dict:
    stats: dict = {"db_bytes": _safe_size(DB_FILE)}
    if not DB_FILE.is_file():
        return stats
    try:
        conn = sqlite3.connect(f"file:{DB_FILE}?mode=ro", uri=True, timeout=2)
        try:
            for name, sql in {
                "songs": "SELECT COUNT(*) FROM songs",
                "artists": "SELECT COUNT(DISTINCT artist) FROM songs WHERE artist != ''",
                "albums": "SELECT COUNT(DISTINCT album) FROM songs WHERE album != ''",
                "playlists": "SELECT COUNT(*) FROM playlists",
                "lyrics_rows": "SELECT COUNT(*) FROM lyrics",
            }.items():
                try:
                    stats[name] = int(conn.execute(sql).fetchone()[0])
                except Exception:
                    continue
        finally:
            conn.close()
    except Exception as exc:
        stats["error"] = str(exc)
    return stats


def _path_like_config_value(value: str) -> bool:
    text = value.strip()
    return (
        text.startswith(("/", "~/", "file://"))
        or re.match(r"^[A-Za-z]:[\\/]", text) is not None
    )


def _sanitize_config_value(value, redact: Callable[[str], str]):
    if isinstance(value, str):
        if _path_like_config_value(value):
            return "<path>"
        return redact(value)
    if isinstance(value, list):
        return [_sanitize_config_value(v, redact) for v in value]
    if isinstance(value, dict):
        return {str(k): _sanitize_config_value(v, redact) for k, v in value.items()}
    return value


def _config_summary(redact: Callable[[str], str]) -> dict:
    try:
        data = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}
    if not isinstance(data, dict):
        return {}
    out: dict = {}
    for key, value in sorted(data.items()):
        if key == "playlist":
            try:
                queue = json.loads(value) if isinstance(value, str) else value
                items = queue.get("items") if isinstance(queue, dict) else None
                out["playlist"] = {
                    "items": len(items) if isinstance(items, list) else 0,
                    "current_index": int(queue.get("currentIndex", -1)) if isinstance(queue, dict) else -1,
                }
            except Exception:
                out["playlist"] = {"items": 0, "current_index": -1}
            continue
        if key in ("sleep_entries", "wake_entries"):
            out[key] = {"count": len(value) if isinstance(value, list) else 0}
            continue
        out[str(key)] = _sanitize_config_value(value, redact)
    return out


def _session_info() -> dict:
    return {
        "xdg_session_type": os.environ.get("XDG_SESSION_TYPE", ""),
        "xdg_current_desktop": os.environ.get("XDG_CURRENT_DESKTOP", ""),
        "wayland_display": bool(os.environ.get("WAYLAND_DISPLAY")),
        "display": bool(os.environ.get("DISPLAY")),
    }


def _collect_info(log_names: list[str], redact: Callable[[str], str]) -> dict:
    return {
        "generated_utc": datetime.now(timezone.utc).isoformat(),
        "redaction": "Home, username, hostname, and configured library roots replaced.",
        "app_version": __version__,
        "python": sys.version.split()[0],
        "platform": platform.platform(),
        "machine": platform.machine(),
        "kernel": platform.release(),
        "cpu_count": os.cpu_count(),
        "os_release": _os_release(),
        "session": _session_info(),
        "qt": _qt_versions(),
        "runtime": _runtime_info(),
        "library": _library_stats(),
        "config": _config_summary(redact),
        "storage": {
            "covers_bytes": _dir_size(COVERS_DIR),
            "backups_present": BACKUPS_DIR.is_dir(),
        },
        "logs": log_names,
    }


def _dir_size(path: Path) -> int:
    total = 0
    try:
        if not path.is_dir():
            return 0
        for item in path.rglob("*"):
            if item.is_file():
                total += _safe_size(item)
    except OSError:
        pass
    return total


def _tail(path: Path, limit: int = _MAX_LOG_BYTES) -> bytes:
    try:
        with path.open("rb") as fh:
            fh.seek(0, 2)
            size = fh.tell()
            fh.seek(max(0, size - limit))
            return fh.read()
    except OSError:
        return b""


def _log_candidates() -> list[tuple[Path, str]]:
    candidates = [
        (DATA_DIR / "aria-launch.log", "aria-launch.log"),
        (DATA_DIR / "crash.log", "crash.log"),
        (DATA_DIR / "qt-install-last.log", "qt-install-last.log"),
        (DATA_DIR / "sep-worker.log", "sep-worker.log"),
        (DATA_DIR / "asr-worker.log", "asr-worker.log"),
        (STATE_DIR / "aria.log", "aria.log"),
        (STATE_DIR / "aria-error.log", "aria-error.log"),
        (STATE_DIR / "smart_dj.log", "smart_dj.log"),
    ]
    try:
        for pattern in ("aria.log.*", "aria-error.log.*"):
            for path in sorted(STATE_DIR.glob(pattern)):
                candidates.append((path, path.name))
        for path in sorted(STATE_DIR.glob("mpv-aria-*.log")):
            candidates.append((path, path.name))
    except OSError:
        pass
    return candidates


def _default_output_path() -> Path:
    downloads = Path.home() / "Downloads"
    folder = downloads if downloads.is_dir() else Path.home()
    stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime())
    return folder / f"aria-diagnostics-{stamp}.zip"


def create_diagnostics_zip(output_path: Path | None = None) -> dict:
    """Write a diagnostics zip and return {ok, path, size, error?}."""
    target = Path(output_path) if output_path else _default_output_path()
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        redact = _redactor()
        log_names: list[str] = []
        with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("README.txt", _README)
            for path, name in _log_candidates():
                if not path.is_file():
                    continue
                data = _tail(path)
                if not data:
                    continue
                text = redact(data.decode("utf-8", "replace"))
                arcname = f"logs/{name}"
                zf.writestr(arcname, text)
                log_names.append(arcname)
            info = _sanitize_obj(_collect_info(log_names, redact), redact)
            zf.writestr("diagnostics.json", json.dumps(info, indent=2))
        return {"ok": True, "path": str(target), "size": _safe_size(target)}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
