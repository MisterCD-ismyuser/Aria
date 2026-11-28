"""Library audio conversion/export."""

from __future__ import annotations

import os
import re
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from app._binaries import clean_env, resolve_bin
from app.cd.backup import _common_root, _resolve_selection, _safe_name


FORMATS: dict[str, dict] = {
    "flac": {"ext": ".flac", "args": ["-c:a", "flac"]},
    "wav": {"ext": ".wav", "args": ["-c:a", "pcm_s16le"]},
    "aiff": {"ext": ".aiff", "args": ["-c:a", "pcm_s16be"]},
    "alac": {"ext": ".m4a", "args": ["-c:a", "alac"]},
    "aac": {"ext": ".m4a", "args": ["-c:a", "aac"]},
    "mp3": {"ext": ".mp3", "args": ["-c:a", "libmp3lame"]},
    "opus": {"ext": ".opus", "args": ["-c:a", "libopus"]},
    "vorbis": {"ext": ".ogg", "args": ["-c:a", "libvorbis"]},
}
COVER_FORMATS = {"flac", "alac", "aac", "mp3"}


def _quality_args(fmt: str, quality: any) -> list[str]:
    if fmt in ("mp3", "aac"):
        try:
            bitrate = int(quality)
        except (TypeError, ValueError):
            bitrate = 320 if fmt == "mp3" else 256
        bitrate = max(64, min(320, bitrate))
        return ["-b:a", f"{bitrate}k"]
    if fmt == "opus":
        try:
            bitrate = int(quality)
        except (TypeError, ValueError):
            bitrate = 192
        bitrate = max(32, min(512, bitrate))
        return ["-b:a", f"{bitrate}k"]
    if fmt == "vorbis":
        try:
            q = float(quality)
        except (TypeError, ValueError):
            q = 6
        return ["-q:a", str(max(0, min(10, q)))]
    if fmt == "flac":
        try:
            level = int(quality)
        except (TypeError, ValueError):
            level = 5
        return ["-compression_level", str(max(0, min(12, level)))]
    return []


def _unique_path(path: Path, used: set[str]) -> Path:
    candidate = path
    counter = 2
    while str(candidate).casefold() in used or candidate.exists():
        candidate = path.with_name(f"{path.stem} ({counter}){path.suffix}")
        counter += 1
    used.add(str(candidate).casefold())
    return candidate


def _output_path(song: dict, source: Path, index: int, output_dir: Path,
                 layout: str, root: Path, ext: str, used: set[str]) -> Path:
    if layout == "preserve":
        try:
            rel = source.relative_to(root)
        except ValueError:
            rel = Path(source.name)
        dest = output_dir / rel.with_suffix(ext)
        if dest.resolve() == source.resolve():
            dest = dest.with_name(f"{dest.stem} (converted){dest.suffix}")
    else:
        artist = _safe_name(song.get("artist") or "Unknown Artist", 90)
        album = _safe_name(song.get("album") or "Unknown Album", 90)
        title = _safe_name(song.get("title") or source.stem, 120)
        title = re.sub(r"^\s*\d+\s*[-._ ]+\s*", "", title).strip() or title
        try:
            track_num = int(song.get("track_num") or index)
        except (TypeError, ValueError):
            track_num = index
        stem = f"{track_num:02d} - {title}" if track_num > 0 else title
        dest = output_dir / artist / album / f"{stem}{ext}"
    return _unique_path(dest, used)


def prepare(options: dict) -> dict:
    import app.library as library
    options = options or {}
    fmt = str(options.get("format") or "flac").lower()
    if fmt not in FORMATS:
        return {"ok": False, "error": "Unsupported output format."}
    songs = _resolve_selection(options.get("selection") or [], library)
    if not songs:
        return {"ok": False, "error": "No songs selected for conversion."}
    output_text = str(options.get("output_dir") or "").strip()
    if not output_text:
        return {"ok": False, "error": "Choose an output folder."}
    output_dir = Path(output_text).expanduser()
    layout = "preserve" if str(options.get("layout") or "preserve") == "preserve" else "artist_album"
    root = _common_root(songs)
    ext = FORMATS[fmt]["ext"]
    used: set[str] = set()
    plans: list[dict] = []
    conflicts: list[dict] = []
    for index, song in enumerate(songs, start=1):
        source = Path(str(song.get("file_path") or ""))
        if not source.is_file():
            continue
        dest = _output_path(song, source, index, output_dir, layout, root, ext, used)
        conflict_index = -1
        copy_dest = ""
        if dest.exists():
            conflict_index = len(conflicts)
            copy_dest = str(_unique_path(
                dest.with_name(f"{dest.stem} (1){dest.suffix}"), used))
            conflicts.append({
                "index": conflict_index,
                "source": str(source),
                "dest": str(dest),
                "copy_dest": copy_dest,
                "rel_path": dest.name,
                "existing_size": dest.stat().st_size,
            })
        plans.append({
            "source": str(source),
            "dest": str(dest),
            "copy_dest": copy_dest,
            "conflict_index": conflict_index,
            "song": song,
        })
    return {
        "ok": True,
        "format": fmt,
        "layout": layout,
        "output_dir": str(output_dir),
        "song_count": len(plans),
        "plans": plans,
        "conflicts": conflicts,
    }


def _run(cmd: list[str], cancel_event, failed_event) -> tuple[int, str]:
    proc = subprocess.Popen(
        cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, start_new_session=True, env=clean_env(),
    )
    while proc.poll() is None:
        if cancel_event.is_set() or failed_event.is_set():
            try:
                os.killpg(proc.pid, 9)
            except OSError:
                pass
            proc.wait()
            return (1, "Cancelled." if cancel_event.is_set()
                    else "Stopped after another conversion failed.")
        time.sleep(0.2)
    out, err = proc.communicate()
    return proc.returncode or 0, (err or "") + (out or "")


def convert(plans: list[dict], conflicts: list[dict], options: dict,
            conflict_actions: list[str], cancel_event, progress, log) -> dict:
    options = options or {}
    fmt = str(options.get("format") or "flac").lower()
    spec = FORMATS.get(fmt)
    if not spec:
        return {"ok": False, "error": "Unsupported output format."}
    try:
        cpu_count = max(1, len(os.sched_getaffinity(0)))
    except Exception:
        cpu_count = max(1, os.cpu_count() or 1)
    try:
        workers = int(options.get("workers") or 1)
    except (TypeError, ValueError):
        workers = 1
    workers = max(1, min(workers, cpu_count, max(1, len(plans))))
    policy = str(options.get("duplicate_action") or "ask")
    if policy not in ("ask", "skip", "overwrite", "copy"):
        policy = "ask"
    actions = list(conflict_actions or [])
    for i in range(len(actions), len(conflicts)):
        actions.append("skip")

    def conflict_action(index: int) -> str:
        if index < 0:
            return "write"
        if policy == "ask":
            action = actions[index] if index < len(actions) else "skip"
        else:
            action = policy
        return action if action in ("skip", "overwrite", "copy", "write") else "skip"

    ffmpeg = resolve_bin("ffmpeg")
    total = len(plans)
    completed = 0
    skipped = 0
    failed = 0
    errors: list[str] = []
    first_error = ""
    error_lock = threading.Lock()
    progress_lock = threading.Lock()
    failed_event = threading.Event()
    progress({"phase": "prepare", "percent": 2})

    def convert_one(item: dict, index: int) -> None:
        nonlocal completed, skipped, failed
        if cancel_event.is_set() or failed_event.is_set():
            return
        source = Path(item["source"])
        dest = Path(item["dest"])
        action = conflict_action(int(item.get("conflict_index") or -1))
        if action == "skip":
            with progress_lock:
                skipped += 1
            return
        if action == "copy" and item.get("copy_dest"):
            dest = Path(item["copy_dest"])
        cmd = [ffmpeg, "-nostdin", "-y", "-i", str(source)]
        cover_value = str(item.get("song", {}).get("cover_art_path") or "").strip()
        cover = Path(cover_value) if cover_value and cover_value != "not-found" else None
        if cover and fmt in COVER_FORMATS and cover.is_file():
            cmd += ["-i", str(cover)]
        cmd += ["-map", "0:a:0"]
        if cover and fmt in COVER_FORMATS and cover.is_file():
            cmd += ["-map", "1:v:0", "-c:v", "copy",
                    "-disposition:v:0", "attached_pic"]
        cmd += ["-map_metadata", "0", *spec["args"], *_quality_args(fmt, options.get("quality"))]
        if fmt == "mp3":
            cmd += ["-id3v2_version", "3", "-write_id3v1", "1"]
        cmd.append(str(dest))
        log(f"Converting {index}/{total}: {source.name}")
        try:
            dest.parent.mkdir(parents=True, exist_ok=True)
            code, output = _run(cmd, cancel_event, failed_event)
        except Exception as exc:
            code, output = 1, str(exc)
        if cancel_event.is_set() or failed_event.is_set():
            return
        if code != 0 or not dest.is_file():
            with error_lock:
                nonlocal first_error
                if not first_error:
                    first_error = f"Could not convert {source.name}: {output[-600:]}"
                failed += 1
            failed_event.set()
            log(first_error)
            return
        with progress_lock:
            completed += 1
            percent = 5 + int(completed / max(1, total) * 90)
        progress({"phase": "convert", "percent": percent})

    with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="aria-convert") as executor:
        futures = [executor.submit(convert_one, item, i + 1)
                   for i, item in enumerate(plans)]
        for future in as_completed(futures):
            try:
                future.result()
            except Exception as exc:
                with error_lock:
                    if not first_error:
                        first_error = f"Conversion worker failed: {exc}"
                failed_event.set()

    if cancel_event.is_set():
        return {"ok": False, "cancelled": True, "converted": completed,
                "skipped": skipped, "failed": failed, "errors": errors}
    if first_error:
        return {"ok": False, "error": first_error, "converted": completed,
                "skipped": skipped, "failed": failed, "errors": errors}
    progress({"phase": "done", "percent": 100})
    return {
        "ok": True,
        "format": fmt,
        "converted": completed,
        "skipped": skipped,
        "failed": failed,
        "workers": workers,
    }
