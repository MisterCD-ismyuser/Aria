"""Audio-CD ripping with ffmpeg's libcdio input and paranoia reads."""

from __future__ import annotations

import os
import re
import shutil
import signal
import subprocess
import time
from pathlib import Path
from typing import Callable

from app._binaries import clean_env, resolve_bin


class CancelledError(Exception):
    """Raised when the user cancels a rip job."""


FORMATS: dict[str, dict] = {
    "flac": {"ext": ".flac", "args": ["-c:a", "flac", "-compression_level", "5"]},
    "wav": {"ext": ".wav", "args": ["-c:a", "pcm_s16le"]},
    "aiff": {"ext": ".aiff", "args": ["-c:a", "pcm_s16be"]},
    "alac": {"ext": ".m4a", "args": ["-c:a", "alac"]},
    "aac": {"ext": ".m4a", "args": ["-c:a", "aac", "-b:a", "256k"]},
    "mp3": {"ext": ".mp3", "args": ["-c:a", "libmp3lame", "-b:a", "320k", "-id3v2_version", "3"]},
    "opus": {"ext": ".opus", "args": ["-c:a", "libopus", "-b:a", "192k"]},
    "vorbis": {"ext": ".ogg", "args": ["-c:a", "libvorbis", "-q:a", "6"]},
}


def _safe_name(value: str, fallback: str = "Unknown") -> str:
    text = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", str(value or ""))
    text = re.sub(r"\s+", " ", text).strip().strip(".")
    return (text or fallback)[:180]


def _track_meta(meta: dict, track: dict) -> dict:
    tracks = meta.get("tracks") if isinstance(meta.get("tracks"), dict) else {}
    return tracks.get(str(track.get("number"))) or {}


def _track_title(meta: dict, track: dict) -> str:
    tm = _track_meta(meta, track)
    return str(tm.get("title") or track.get("title") or f"Track {track.get('number', '')}").strip()


def _track_artist(meta: dict, track: dict) -> str:
    tm = _track_meta(meta, track)
    return str(tm.get("artist") or meta.get("artist") or "Unknown Artist").strip()


def _start_seconds(track: dict) -> float:
    try:
        return max(0.0, float(track.get("start_lba") or 0) / 75.0)
    except (TypeError, ValueError):
        return 0.0


def _duration_seconds(track: dict, tracks: list[dict], index: int) -> float:
    try:
        duration = float(track.get("duration_ms") or 0) / 1000.0
    except (TypeError, ValueError):
        duration = 0.0
    if duration > 0:
        return duration
    if index + 1 < len(tracks):
        return max(0.0, _start_seconds(tracks[index + 1]) - _start_seconds(track))
    return 0.0


def _album_dir(destination: str, artist: str, album: str,
               auto_folders: bool = True) -> Path:
    raw = str(destination or "").strip()
    if raw and ("<Artist>" in raw or "<Album>" in raw or "{artist}" in raw or "{album}" in raw):
        raw = (raw.replace("<Artist>", _safe_name(artist, "Unknown Artist"))
                   .replace("<Album>", _safe_name(album, "Audio CD"))
                   .replace("{artist}", _safe_name(artist, "Unknown Artist"))
                   .replace("{album}", _safe_name(album, "Audio CD")))
        return Path(raw).expanduser()
    base = Path(raw).expanduser() if raw else Path.home() / "Music"
    if not auto_folders:
        return base
    return base / _safe_name(artist, "Unknown Artist") / _safe_name(album, "Audio CD")


def _metadata_args(meta: dict, track: dict, total: int) -> list[str]:
    number = int(track.get("number") or 0)
    title = _track_title(meta, track)
    artist = _track_artist(meta, track)
    album = str(meta.get("album") or "Audio CD")
    album_artist = str(meta.get("album_artist") or meta.get("artist") or "Unknown Artist")
    year = str(meta.get("year") or "")
    args = [
        "-metadata", f"title={title}",
        "-metadata", f"artist={artist}",
        "-metadata", f"album={album}",
        "-metadata", f"album_artist={album_artist}",
        "-metadata", f"track={number}/{total}",
    ]
    if year:
        args.extend(["-metadata", f"date={year}"])
    genres = str(meta.get("genres") or meta.get("genre") or "").strip()
    if genres:
        args.extend(["-metadata", f"genre={genres}"])
    return args


def _ffmpeg_args(device: str, track: dict, tracks: list[dict], index: int,
                 fmt: str, meta: dict) -> tuple[list[str], float]:
    spec = FORMATS[fmt]
    start = _start_seconds(track)
    duration = _duration_seconds(track, tracks, index)
    cmd = [
        resolve_bin("ffmpeg"), "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
        "-f", "libcdio", "-paranoia_mode", "full",
        "-ss", f"{start:.3f}", "-t", f"{duration:.3f}",
        "-i", device,
        "-map", "0:a:0", "-vn", "-map_metadata", "-1",
        *spec["args"],
        *_metadata_args(meta, track, len(tracks)),
    ]
    return cmd, duration


def _run(cmd: list[str], cancel_event, output: Path | None = None) -> str:
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
        env=clean_env(),
    )
    while proc.poll() is None:
        if cancel_event is not None and cancel_event.is_set():
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except OSError:
                pass
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except OSError:
                    pass
            if output is not None:
                try:
                    output.unlink()
                except OSError:
                    pass
            raise CancelledError()
        time.sleep(0.15)
    stderr = proc.stderr.read() if proc.stderr else ""
    if proc.returncode != 0:
        raise RuntimeError(stderr.strip()[-1000:] or f"ffmpeg exited with {proc.returncode}")
    return stderr


def _prepare_cover(meta: dict, album_dir: Path, log: Callable[[str], None]) -> str:
    url = str(meta.get("cover_url") or "")
    if not url:
        return ""
    try:
        from app.metadata import download_cover_art
        pending = download_cover_art(
            url,
            str(meta.get("artist") or ""),
            str(meta.get("album") or ""),
            music_root=str(album_dir),
        )
        if not pending:
            return ""
        dest = album_dir / "cover.jpg"
        shutil.copy2(pending, dest)
        log(f"Cover saved: {dest}")
        return str(dest)
    except Exception as exc:
        log(f"Cover download failed: {exc}")
        return ""


def _tag(meta: dict, track: dict, path: Path, cover: str, total: int,
         cancel_event, log: Callable[[str], None]) -> None:
    if not cover:
        return
    try:
        from app.metadata import write_metadata_to_file
        write_metadata_to_file(
            str(path),
            {
                "title": _track_title(meta, track),
                "artist": _track_artist(meta, track),
                "album": str(meta.get("album") or "Audio CD"),
                "year": str(meta.get("year") or ""),
                "track_num": int(track.get("number") or 0),
                "genre": str(meta.get("genres") or meta.get("genre") or ""),
            },
            "cover_only",
            cover,
        )
    except Exception as exc:
        log(f"Cover tag failed for {path.name}: {exc}")


def rip_tracks(
    device: str,
    tracks: list[dict],
    options: dict,
    config: dict | None = None,
    cancel_event=None,
    progress: Callable[[dict], None] | None = None,
    log: Callable[[str], None] | None = None,
) -> dict:
    """Rip the given TOC tracks. Returns a JSON-serializable result dict."""
    config = config or {}
    options = options or {}
    tracks = [t for t in (tracks or []) if isinstance(t, dict)]
    if not tracks:
        return {"ok": False, "error": "No tracks to rip."}

    fmt = str(options.get("format") or config.get("cd_rip_format") or "flac").lower()
    if fmt not in FORMATS:
        fmt = "flac"
    spec = FORMATS[fmt]
    meta = options.get("metadata") if isinstance(options.get("metadata"), dict) else {}
    artist = str(meta.get("album_artist") or meta.get("artist") or "Unknown Artist")
    album = str(meta.get("album") or "Audio CD")
    destination = str(options.get("destination") or config.get("cd_rip_destination") or "")
    auto_folders = bool(options.get("auto_folders", config.get("cd_rip_auto_folders", True)))
    add_to_library = bool(options.get("add_to_library", config.get("cd_rip_auto_add", True)))
    verify = bool(options.get("verify", config.get("cd_rip_verify", False)))
    album_dir = _album_dir(destination, artist, album, auto_folders)
    album_dir.mkdir(parents=True, exist_ok=True)

    log = log or (lambda _line: None)
    progress = progress or (lambda _info: None)
    files: list[str] = []
    errors: list[str] = []
    added = 0
    cover = _prepare_cover(meta, album_dir, log)

    def emit(phase: str, index: int, number: int, title: str, path: str = "") -> None:
        progress({
            "phase": phase,
            "track": index + 1,
            "number": number,
            "total": len(tracks),
            "percent": int(((index + (0.5 if phase != "done" else 1)) / len(tracks)) * 100),
            "title": title,
            "file": path,
        })

    for index, track in enumerate(tracks):
        if cancel_event is not None and cancel_event.is_set():
            raise CancelledError()
        number = int(track.get("number") or index + 1)
        title = _track_title(meta, track)
        safe_title = _safe_name(title, f"Track {number}")
        out = album_dir / f"{number:02d} - {safe_title}{spec['ext']}"
        cmd, duration = _ffmpeg_args(device, track, tracks, index, fmt, meta)
        cmd.append(str(out))
        emit("rip", index, number, title, str(out))
        log(f"Ripping track {number}: {title}")
        try:
            _run(cmd, cancel_event, out)
            if verify:
                emit("verify", index, number, title, str(out))
                vcmd = [
                    resolve_bin("ffmpeg"), "-hide_banner", "-nostdin", "-loglevel", "error",
                    "-f", "libcdio", "-paranoia_mode", "full",
                    "-ss", f"{_start_seconds(track):.3f}", "-t", f"{duration:.3f}",
                    "-i", device, "-map", "0:a:0", "-f", "null", "-",
                ]
                _run(vcmd, cancel_event)
            _tag(meta, track, out, cover, len(tracks), cancel_event, log)
            files.append(str(out))
            if add_to_library:
                try:
                    from app.library import insert_song
                    song_id = insert_song({
                        "title": title,
                        "artist": _track_artist(meta, track),
                        "album": album,
                        "track_num": number,
                        "duration_ms": int(track.get("duration_ms") or duration * 1000),
                        "year": int(meta.get("year")) if str(meta.get("year") or "").isdigit() else None,
                        "genre": str(meta.get("genres") or meta.get("genre") or ""),
                        "cover_art_path": cover or "",
                        "file_path": str(out),
                        "file_name": out.name,
                        "format": spec["ext"].lstrip("."),
                    })
                    if song_id:
                        added += 1
                except Exception as exc:
                    log(f"Library add failed for {out.name}: {exc}")
            log(f"Done: {out.name}")
        except CancelledError:
            raise
        except Exception as exc:
            msg = f"Track {number} failed: {exc}"
            errors.append(msg)
            log(msg)
        emit("done", index, number, title, str(out))

    return {
        "ok": bool(files),
        "files": files,
        "errors": errors,
        "added": added,
        "album_dir": str(album_dir),
        "format": fmt,
        "cancelled": False,
    }
