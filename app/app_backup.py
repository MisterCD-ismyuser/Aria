"""Full application-data backup as a single portable zip."""

from __future__ import annotations

import json
import logging
import os
import shutil
import sqlite3
import tempfile
import threading
import time
import zipfile
from datetime import datetime
from pathlib import Path

from app import __version__
from app.paths import (
    BACKUPS_DIR,
    CONFIG_FILE,
    COVERS_DIR,
    DATA_DIR,
    DB_FILE,
    EDITOR_HISTORY_FILE,
    EDITOR_SESSION_FILE,
    THEMES_FILE,
)

logger = logging.getLogger(__name__)

_LOCK = threading.Lock()

BACKUP_DIR_KEY = "app_backup_dir"
BACKUP_NAME = "aria-appdata.zip"
KNOWN_GOOD_NAME = "aria-appdata-known-good.zip"
MANIFEST_NAME = "aria-appdata.json"
_SQLITE_FILES = (
    (DB_FILE, "library.db"),
    (DATA_DIR / "radio_favorites.db", "radio_favorites.db"),
    (DATA_DIR / "cd_overrides.db", "cd_overrides.db"),
)
_PLAIN_FILES = (
    (CONFIG_FILE, "config.json"),
    (THEMES_FILE, "custom_themes.json"),
    (EDITOR_HISTORY_FILE, "editor_history.json"),
    (EDITOR_SESSION_FILE, "editor_session.json"),
)


def _config() -> dict:
    try:
        if CONFIG_FILE.is_file():
            data = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
    except Exception:
        pass
    return {}


def get_backup_dir() -> Path:
    raw = str(_config().get(BACKUP_DIR_KEY) or "").strip()
    return Path(raw).expanduser() if raw else BACKUPS_DIR


def _paths() -> tuple[Path, Path]:
    root = get_backup_dir()
    return root / BACKUP_NAME, root / KNOWN_GOOD_NAME


def _sqlite_snapshot(source: Path, dest: Path) -> None:
    src = sqlite3.connect(str(source), timeout=5)
    try:
        dst = sqlite3.connect(str(dest))
        try:
            src.backup(dst)
        finally:
            dst.close()
    finally:
        src.close()


def _write_zip(target: Path, label: str) -> bool:
    root = target.parent
    if root != BACKUPS_DIR and not root.is_dir():
        logger.error("[Backup] configured backup folder is unavailable: %s", root)
        return False
    root.mkdir(parents=True, exist_ok=True)
    tmp_zip = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    files: list[dict] = []
    created = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    try:
        with tempfile.TemporaryDirectory(prefix="aria-appdata-") as temp_dir:
            staging = Path(temp_dir)
            snapshots: list[tuple[Path, str]] = []
            for source, name in _SQLITE_FILES:
                if not source.is_file():
                    continue
                dest = staging / name
                try:
                    _sqlite_snapshot(source, dest)
                    snapshots.append((dest, name))
                except Exception as exc:
                    logger.warning("[Backup] could not snapshot %s: %s", source, exc)
            with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED,
                                 allowZip64=True) as zf:
                for source, name in snapshots:
                    zf.write(source, name)
                    files.append({"path": name, "size": source.stat().st_size})
                for source, name in _PLAIN_FILES:
                    if source.is_file():
                        zf.write(source, name)
                        files.append({"path": name, "size": source.stat().st_size})
                if COVERS_DIR.is_dir():
                    backup_root = root.resolve()
                    try:
                        backup_root.relative_to(COVERS_DIR.resolve())
                        nested = True
                    except ValueError:
                        nested = False
                    for source in COVERS_DIR.rglob("*"):
                        if not source.is_file():
                            continue
                        if nested:
                            try:
                                source.resolve().relative_to(backup_root)
                                continue
                            except ValueError:
                                pass
                        rel = Path("covers") / source.relative_to(COVERS_DIR)
                        zf.write(source, rel.as_posix())
                        files.append({"path": rel.as_posix(), "size": source.stat().st_size})
                manifest = {
                    "aria_appdata_version": 1,
                    "kind": "appdata",
                    "label": label,
                    "created_utc": created,
                    "app_version": __version__,
                    "files": files,
                }
                zf.writestr(MANIFEST_NAME, json.dumps(manifest, indent=2, ensure_ascii=False))
        os.replace(tmp_zip, target)
        logger.info("[Backup] app data written to %s", target)
        return True
    except Exception as exc:
        logger.error("[Backup] app data backup failed: %s", exc)
        try:
            tmp_zip.unlink()
        except OSError:
            pass
        return False


def create_backup() -> bool:
    target, _known = _paths()
    with _LOCK:
        return _write_zip(target, "Aria App Data")


def save_known_good() -> bool:
    _latest, target = _paths()
    with _LOCK:
        return _write_zip(target, "Aria App Data Known Good")


def check_and_backup_if_stale(max_age_seconds: int = 86400) -> bool:
    target, _known = _paths()
    try:
        age = time.time() - target.stat().st_mtime if target.is_file() else None
    except OSError:
        age = None
    if age is not None and age < max_age_seconds:
        return False
    return create_backup()


def _zip_healthy(path: Path) -> bool:
    try:
        with zipfile.ZipFile(path, "r") as zf:
            names = set(zf.namelist())
            if MANIFEST_NAME not in names or "library.db" not in names:
                return False
            return zf.getinfo("library.db").file_size > 0
    except Exception:
        return False


def _detail(path: Path, slot: str) -> dict:
    stat = path.stat()
    return {
        "slot": slot,
        "size": stat.st_size,
        "mtime": datetime.fromtimestamp(stat.st_mtime).isoformat(),
        "healthy": _zip_healthy(path),
    }


def get_backup_details() -> list[dict]:
    latest, known = _paths()
    details: list[dict] = []
    if latest.is_file():
        details.append(_detail(latest, "latest"))
    if known.is_file():
        details.append(_detail(known, "known_good"))
    return details


def get_backup_info() -> dict:
    latest, _known = _paths()
    return {
        "backups": get_backup_details(),
        "last_backup_time": latest.stat().st_mtime if latest.is_file() else 0,
        "backup_dir": str(get_backup_dir()),
    }


def restore_from_slot(slot: str) -> bool:
    with _LOCK:
        return _restore_from_slot(slot)


def _restore_from_slot(slot: str) -> bool:
    latest, known = _paths()
    source = known if slot == "known_good" else latest
    if not source.is_file():
        logger.error("[Backup] restore source missing: %s", source)
        return False
    try:
        with tempfile.TemporaryDirectory(prefix="aria-appdata-restore-") as temp_dir:
            staging = Path(temp_dir)
            with zipfile.ZipFile(source, "r") as zf:
                zf.extractall(staging)
            for _source, name in _SQLITE_FILES:
                src = staging / name
                if src.is_file():
                    dest = next(s for s, n in _SQLITE_FILES if n == name)
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    for suffix in ("-wal", "-shm"):
                        try:
                            dest.with_name(dest.name + suffix).unlink(missing_ok=True)
                        except OSError:
                            pass
                    shutil.copy2(src, dest)
            for _source, name in _PLAIN_FILES:
                src = staging / name
                if src.is_file():
                    dest = next(s for s, n in _PLAIN_FILES if n == name)
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src, dest)
            covers = staging / "covers"
            if covers.is_dir():
                COVERS_DIR.mkdir(parents=True, exist_ok=True)
                shutil.copytree(covers, COVERS_DIR, dirs_exist_ok=True)
        logger.info("[Backup] app data restored from %s", source)
        return True
    except Exception as exc:
        logger.error("[Backup] app data restore failed: %s", exc)
        return False
