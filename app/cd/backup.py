"""Library-to-optical data backup: selection, manifest, volume splitting, ISOs."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import threading
import tempfile
import time
import uuid
from pathlib import Path

from app import __version__
from app._binaries import clean_env, resolve_bin


MEDIA_CAPACITY = {
    "dvd_plus_r": ("DVD+R", 4_700_000_000),
    "dvd_plus_r_dl": ("DVD+R DL", 8_500_000_000),
    "bd_r": ("BD-R", 25_000_000_000),
    "bd_r_dl": ("BD-R DL", 50_000_000_000),
    "m_disc_dvd": ("M-DISC DVD", 4_700_000_000),
    "m_disc_bd": ("M-DISC BD", 25_000_000_000),
    "m_disc_bd_dl": ("M-DISC BD DL", 50_000_000_000),
    "m_disc_bd_xl": ("M-DISC BD XL", 100_000_000_000),
}
LYRIC_EXTS = {".lrc", ".srt", ".vtt", ".ttml", ".txt", ".json", ".srv1", ".srv2", ".srv3"}


class CancelledError(Exception):
    pass


def _safe_name(value: str, fallback: str = "Backup") -> str:
    text = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", str(value or ""))
    text = re.sub(r"\s+", " ", text).strip().strip(".")
    return (text or fallback)[:120]


def _json_bytes(data) -> bytes:
    return json.dumps(data, indent=2, ensure_ascii=False).encode("utf-8")


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _resolve_selection(items: list[dict], library) -> list[dict]:
    songs: dict[str, dict] = {}
    for item in items or []:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("type") or "")
        try:
            if kind == "library":
                rows = library.get_all_songs()
            elif kind == "album":
                album = str(item.get("album") or "")
                artist = str(item.get("artist") or "")
                artist_key = library._normalize_artist_key(artist) if artist else ""
                rows = [
                    s for s in library.get_all_songs()
                    if str(s.get("album") or "").casefold() == album.casefold()
                    and (not artist_key
                         or library._normalize_artist_key(str(s.get("artist") or "")) == artist_key)
                ]
            elif kind == "artist":
                artist = str(item.get("artist") or "")
                artist_key = library._normalize_artist_key(artist)
                rows = [
                    s for s in library.get_all_songs()
                    if library._normalize_artist_key(str(s.get("artist") or "")) == artist_key
                ]
            elif kind == "playlist":
                rows = library.get_playlist_songs(int(item.get("id") or 0))
            elif kind == "song":
                song = library.get_song(int(item.get("id") or 0))
                rows = [song] if song else []
            else:
                continue
        except Exception:
            continue
        for song in rows:
            path = str(song.get("file_path") or "")
            if path and Path(path).is_file():
                songs[path] = song
    return list(songs.values())


def _common_root(songs: list[dict]) -> Path:
    parents = [str(Path(s["file_path"]).parent) for s in songs]
    if not parents:
        return Path.home()
    try:
        common = os.path.commonpath(parents)
        return Path(common)
    except ValueError:
        return Path.home()


def _album_group(song: dict) -> str:
    """Stable grouping key so a logical album stays on one disc."""
    album = str(song.get("album") or "").strip()
    if album:
        return "album:" + album.casefold()
    path = Path(str(song.get("file_path") or ""))
    return "folder:" + str(path.parent).casefold()


def _add_file(entries: dict[str, dict], source: Path, rel: Path) -> None:
    rel_text = rel.as_posix()
    if rel_text in entries or not source.is_file():
        return
    entries[rel_text] = {"source": source, "rel": rel, "size": source.stat().st_size}


def _collect_files(songs: list[dict], options: dict, root: Path,
                   cancel_event) -> tuple[dict[str, dict], dict]:
    entries: dict[str, dict] = {}
    for song in songs:
        if cancel_event.is_set():
            raise CancelledError()
        src = Path(str(song.get("file_path") or ""))
        try:
            rel = src.relative_to(root)
        except ValueError:
            rel = Path("_music") / src.name
        _add_file(entries, src, rel)
        if rel.as_posix() in entries:
            entries[rel.as_posix()]["group"] = _album_group(song)

    if options.get("artwork", True):
        for song in songs:
            if cancel_event.is_set():
                raise CancelledError()
            cover = str(song.get("cover_art_path") or "")
            if not cover or cover == "not-found":
                continue
            src = Path(cover)
            if not src.is_file():
                continue
            try:
                rel = src.relative_to(root)
            except ValueError:
                rel = Path("_artwork") / _safe_name(
                    f"{song.get('artist', '')}_{song.get('album', '')}", "cover"
                ) + src.suffix.lower()
            _add_file(entries, src, rel)
            if rel.as_posix() in entries:
                entries[rel.as_posix()]["group"] = _album_group(song)

    if options.get("lyrics", True):
        for song in songs:
            if cancel_event.is_set():
                raise CancelledError()
            audio = Path(str(song.get("file_path") or ""))
            if not audio.parent.is_dir():
                continue
            for lyric in audio.parent.iterdir():
                if lyric.suffix.lower() in LYRIC_EXTS and lyric.is_file():
                    try:
                        rel = lyric.relative_to(root)
                    except ValueError:
                        rel = Path("_lyrics") / lyric.name
                    _add_file(entries, lyric, rel)
                    if rel.as_posix() in entries:
                        entries[rel.as_posix()]["group"] = _album_group(song)

    extras: dict[str, dict] = {}
    return entries, extras


def _extra_entries(extras: dict[str, dict]) -> list[dict]:
    entries: list[dict] = []
    for rel, info in extras.items():
        size = len(_json_bytes(info["json"])) if "json" in info else int(info.get("size") or 0)
        entries.append({**info, "rel": Path(rel), "size": size})
    return entries


def _split_volumes(entries: list[dict], extras: dict[str, dict], capacity: int,
                   warnings: list[str] | None = None) -> list[list[dict]]:
    groups: dict[str, list[dict]] = {}
    for entry in entries:
        key = str(entry.get("group") or Path(entry["rel"]).parent)
        groups.setdefault(key, []).append(entry)
    extra_entries = _extra_entries(extras)
    volumes: list[list[dict]] = []
    current: list[dict] = []
    current_size = 0
    ordered = sorted(
        groups.items(),
        key=lambda item: min(str(entry["rel"]).casefold() for entry in item[1]),
    )
    for _key, group in ordered:
        group_size = sum(e["size"] for e in group)
        if current and current_size + group_size > capacity:
            volumes.append(current)
            current = []
            current_size = 0
        if group_size > capacity and len(group) > 1:
            if warnings is not None:
                label = str(Path(group[0]["rel"]).parent)
                warnings.append(
                    f"'{label}' is larger than one disc and must be split across volumes."
                )
            for entry in group:
                if current and current_size + entry["size"] > capacity:
                    volumes.append(current)
                    current = []
                    current_size = 0
                current.append(entry)
                current_size += entry["size"]
            continue
        current.extend(group)
        current_size += group_size
    if extra_entries:
        if current and current_size + sum(e["size"] for e in extra_entries) > capacity:
            volumes.append(current)
            current = []
        current.extend(extra_entries)
    if current:
        volumes.append(current)
    return volumes or [[]]


def _stage_volume(volume: list[dict], manifest: dict, label: str) -> Path:
    manifest["label"] = label
    staging = Path(tempfile.mkdtemp(prefix="aria-backup-"))
    for entry in volume:
        dest = staging / entry["rel"]
        dest.parent.mkdir(parents=True, exist_ok=True)
        if "json" in entry:
            dest.write_bytes(_json_bytes(entry["json"]))
        else:
            source = Path(entry["source"])
            try:
                os.link(source, dest)
            except OSError:
                shutil.copy2(source, dest)
    (staging / "aria-backup.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    return staging


def _run_xorriso(cmd: list[str], cancel_event) -> None:
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, start_new_session=True, env=clean_env())
    while proc.poll() is None:
        if cancel_event.is_set():
            try:
                os.killpg(proc.pid, 9)
            except OSError:
                pass
            proc.wait()
            raise CancelledError()
        time.sleep(0.2)
    _, err = proc.communicate()
    if proc.returncode != 0:
        raise RuntimeError((err or "xorriso failed").strip()[-1200:])


def estimate(selection: list[dict], options: dict) -> dict:
    """Return selected song/file sizes and projected ISO volume count."""
    import app.library as library
    options = options or {}
    songs = _resolve_selection(selection, library)
    media_key = str(options.get("media") or "bd_r")
    media_label, capacity = MEDIA_CAPACITY.get(media_key, MEDIA_CAPACITY["bd_r"])
    if not songs:
        return {"ok": True, "songs": 0, "items": len(selection or []),
                "bytes": 0, "discs": 0, "capacity": capacity,
                "media": media_label}
    root = _common_root(songs)
    entries, extras = _collect_files(songs, options, root, threading.Event())
    materialized = [{**info, "rel": Path(rel)} for rel, info in entries.items()]
    if options.get("split", True) is False:
        discs = 1
    else:
        discs = len(_split_volumes(materialized, extras, capacity))
    total = sum(e["size"] for e in materialized)
    total += sum(e["size"] for e in _extra_entries(extras))
    return {
        "ok": True,
        "songs": len(songs),
        "items": len(selection or []),
        "bytes": total,
        "discs": discs,
        "capacity": capacity,
        "media": media_label,
    }


def backup(selection: list[dict], options: dict, cancel_event,
           progress, log) -> dict:
    import app.library as library
    options = options or {}
    songs = _resolve_selection(selection, library)
    if not songs:
        return {"ok": False, "error": "No songs selected for backup."}
    media_key = str(options.get("media") or "bd_r")
    media_label, capacity = MEDIA_CAPACITY.get(media_key, MEDIA_CAPACITY["bd_r"])
    output_dir = Path(str(options.get("output_dir") or "")).expanduser()
    if not str(output_dir):
        output_dir = Path.home() / "Aria Backups"
    output_dir.mkdir(parents=True, exist_ok=True)
    root = _common_root(songs)
    log(f"Selected {len(songs)} song(s); root hint: {root}")

    entries, extras = _collect_files(songs, options, root, cancel_event)
    materialized: list[dict] = []
    for rel, info in entries.items():
        materialized.append({**info, "rel": Path(rel)})
    split_warnings: list[str] = []
    if options.get("split", True) is False:
        volumes = [materialized + _extra_entries(extras)]
    else:
        volumes = _split_volumes(materialized, extras, capacity, split_warnings)
    for warning in split_warnings:
        log(warning)
    total = len(volumes)
    append_number = bool(options.get("append_disc_number", True)) and total > 1
    base_limit = 29 if append_number else 32
    label = _safe_name(str(options.get("label") or "Aria Library Backup"))[:base_limit].strip()
    if not label:
        label = "Aria Library Backup"[:base_limit]
    backup_id = uuid.uuid4().hex
    created = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    images: list[str] = []
    errors: list[str] = []
    xorriso = resolve_bin("xorriso")
    if append_number and total > 99:
        log("More than 99 volumes; disc names will be shortened to fit 32 characters.")

    for index, volume in enumerate(volumes):
        if cancel_event.is_set():
            raise CancelledError()
        progress({"phase": "hash", "volume": index + 1, "total": total,
                  "percent": int(index / total * 100)})
        files_manifest = []
        for entry in volume:
            item = {"path": entry["rel"].as_posix(), "size": entry["size"]}
            if "source" in entry:
                try:
                    item["sha256"] = _sha256(Path(entry["source"]))
                except Exception:
                    item["sha256"] = ""
            else:
                item["sha256"] = hashlib.sha256(_json_bytes(entry["json"])).hexdigest()
            files_manifest.append(item)
        suffix = f" {index + 1}" if append_number else ""
        volume_label = (label[:32 - len(suffix)] + suffix).strip() if suffix else label
        manifest = {
            "aria_backup_version": 1,
            "backup_id": backup_id,
            "label": volume_label,
            "created_utc": created,
            "app_version": __version__,
            "volume": index + 1,
            "volumes_total": total,
            "media": media_label,
            "selection": selection,
            "includes": {k: bool(options.get(k, True)) for k in (
                "artwork", "lyrics")},
            "root_hint": str(root),
            "files": files_manifest,
        }
        staging = _stage_volume(volume, manifest, volume_label)
        image = output_dir / f"{volume_label}.iso"
        log(f"Creating image {index + 1}/{total}: {image.name}")
        try:
            _run_xorriso([
                xorriso, "-as", "mkisofs", "-R", "-J", "-joliet-long",
                "-V", volume_label, "-o", str(image), str(staging),
            ], cancel_event)
            images.append(str(image))
            progress({"phase": "image", "volume": index + 1, "total": total,
                      "percent": int((index + 1) / total * 100), "file": str(image)})
        except CancelledError:
            raise
        except Exception as exc:
            errors.append(f"Disc {index + 1}: {exc}")
            log(f"Image failed: {exc}")
        finally:
            shutil.rmtree(staging, ignore_errors=True)

    return {
        "ok": bool(images),
        "images": images,
        "errors": errors,
        "volumes": total,
        "media": media_label,
        "output_dir": str(output_dir),
        "songs": len(songs),
        "warnings": split_warnings,
    }
