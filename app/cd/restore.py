"""Scan and restore Aria Music Backup discs."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
from pathlib import Path

from app.cd.data_disc import mount_disc

MANIFEST_NAME = "aria-backup.json"


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _manifest_path(mount: Path) -> Path | None:
    direct = mount / MANIFEST_NAME
    if direct.is_file():
        return direct
    try:
        for path in mount.rglob(MANIFEST_NAME):
            if path.is_file():
                return path
    except OSError:
        pass
    return None


def _safe_rel(value: str) -> Path | None:
    rel = Path(str(value or ""))
    if not rel.parts or rel.is_absolute():
        return None
    if any(part in ("", ".", "..") for part in rel.parts):
        return None
    return rel


def scan(device: str) -> dict:
    mount_text, error = mount_disc(device)
    if not mount_text:
        return {"ok": False, "error": error or "Could not mount the disc."}
    mount = Path(mount_text)
    manifest_path = _manifest_path(mount)
    if not manifest_path:
        return {
            "ok": False,
            "error": "No aria-backup.json found on this disc.",
            "mount_point": str(mount),
        }
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception as exc:
        return {"ok": False, "error": f"Could not read backup manifest: {exc}"}
    if not isinstance(manifest, dict) or manifest.get("aria_backup_version") != 1:
        return {"ok": False, "error": "Unsupported Aria backup manifest version."}
    files = manifest.get("files")
    if not isinstance(files, list):
        return {"ok": False, "error": "Backup manifest has no file list."}
    total_bytes = 0
    for entry in files:
        if not isinstance(entry, dict):
            continue
        if _safe_rel(str(entry.get("path") or "")) is None:
            return {"ok": False, "error": "Backup manifest contains an unsafe path."}
        try:
            total_bytes += max(0, int(entry.get("size") or 0))
        except (TypeError, ValueError):
            pass
    return {
        "ok": True,
        "device": str(device or ""),
        "mount_point": str(mount),
        "manifest_path": str(manifest_path),
        "backup_id": str(manifest.get("backup_id") or ""),
        "label": str(manifest.get("label") or mount.name),
        "volume": int(manifest.get("volume") or 1),
        "volumes_total": int(manifest.get("volumes_total") or 1),
        "created_utc": str(manifest.get("created_utc") or ""),
        "app_version": str(manifest.get("app_version") or ""),
        "media": str(manifest.get("media") or ""),
        "includes": manifest.get("includes") or {},
        "root_hint": str(manifest.get("root_hint") or ""),
        "file_count": len(files),
        "total_bytes": total_bytes,
        "label": mount.name,
    }


def restore(manifest: dict, mount_point: str, manifest_path: str, mode: str,
            target_root: str, cancel_event, progress, log) -> dict:
    mode = "replace" if str(mode or "").lower() == "replace" else "merge"
    target = Path(str(target_root or "")).expanduser()
    if not str(target):
        return {"ok": False, "error": "Choose a restore folder."}
    try:
        manifest_file = Path(manifest_path)
        manifest_data = json.loads(manifest_file.read_text(encoding="utf-8"))
    except Exception:
        manifest_data = manifest
    files = manifest_data.get("files") if isinstance(manifest_data, dict) else None
    if not isinstance(files, list) or not files:
        return {"ok": False, "error": "This backup manifest has no files."}

    mount = Path(str(mount_point or ""))
    if not mount.is_dir():
        return {"ok": False, "error": "The backup disc is no longer mounted."}

    target.mkdir(parents=True, exist_ok=True)
    total_bytes = 0
    for entry in files:
        if isinstance(entry, dict):
            try:
                total_bytes += max(0, int(entry.get("size") or 0))
            except (TypeError, ValueError):
                pass
    copied = 0
    skipped = 0
    failed = 0
    done_bytes = 0
    errors: list[str] = []
    copied_files: list[str] = []
    progress({"phase": "prepare", "percent": 2})
    total = len(files)
    log(f"Restoring volume {manifest_data.get('volume', 1)} of "
        f"{manifest_data.get('volumes_total', 1)} into {target} ({mode}).")

    for index, entry in enumerate(files, start=1):
        if cancel_event.is_set():
            return {"ok": False, "cancelled": True, "copied": copied,
                    "skipped": skipped, "errors": errors}
        if not isinstance(entry, dict):
            continue
        rel = _safe_rel(str(entry.get("path") or ""))
        if rel is None:
            failed += 1
            errors.append(f"Unsafe path in manifest: {entry.get('path')}")
            continue
        source = mount / rel
        dest = target / rel
        size = 0
        try:
            size = max(0, int(entry.get("size") or 0))
        except (TypeError, ValueError):
            pass
        if mode == "merge" and dest.exists():
            skipped += 1
            done_bytes += size
            continue
        if not source.is_file():
            failed += 1
            errors.append(f"Missing on disc: {rel.as_posix()}")
            continue
        try:
            dest.parent.mkdir(parents=True, exist_ok=True)
            temp = dest.with_name(dest.name + ".aria-restore")
            shutil.copy2(source, temp)
            expected = str(entry.get("sha256") or "")
            if expected and _sha256(temp) != expected:
                try:
                    temp.unlink()
                except OSError:
                    pass
                failed += 1
                errors.append(f"Checksum mismatch: {rel.as_posix()}")
                continue
            os.replace(temp, dest)
            copied += 1
            copied_files.append(str(dest))
            done_bytes += size or dest.stat().st_size
            log(f"Copied {index}/{total}: {rel.as_posix()}")
        except Exception as exc:
            failed += 1
            errors.append(f"{rel.as_posix()}: {exc}")
            log(f"Failed {rel.as_posix()}: {exc}")
        if total_bytes > 0:
            percent = 5 + int(min(1.0, done_bytes / total_bytes) * 65)
        else:
            percent = 5 + int(index / max(1, total) * 65)
        progress({"phase": "copy", "percent": max(5, min(70, percent))})

    if cancel_event.is_set():
        return {"ok": False, "cancelled": True, "copied": copied,
                "skipped": skipped, "errors": errors}

    imported = 0
    import_skipped = 0
    import_errors = 0
    if copied_files:
        progress({"phase": "import", "percent": 75})
        log("Importing restored songs into the library…")
        try:
            import app.library as library
            result = json.loads(library.import_restored_files(copied_files))
            imported = int(result.get("imported") or 0)
            import_skipped = int(result.get("skipped") or 0)
            import_errors = int(result.get("errors") or 0)
            log(f"Imported {imported} restored song(s) into the library")
        except Exception as exc:
            import_errors += 1
            errors.append(f"Library import failed: {exc}")
            log(f"Library import failed: {exc}")
    else:
        log("No new files were copied; skipped library import.")

    progress({"phase": "done", "percent": 100})
    return {
        "ok": failed == 0,
        "mode": mode,
        "target_root": str(target),
        "backup_id": str(manifest_data.get("backup_id") or ""),
        "label": str(manifest_data.get("label") or ""),
        "volume": int(manifest_data.get("volume") or 1),
        "volumes_total": int(manifest_data.get("volumes_total") or 1),
        "copied": copied,
        "skipped": skipped,
        "failed": failed,
        "imported": imported,
        "import_skipped": import_skipped,
        "import_errors": import_errors,
        "errors": errors[-50:],
    }
