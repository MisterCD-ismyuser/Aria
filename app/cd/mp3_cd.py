"""MP3 CD burning: transcode tracks to MP3 and write a data CD."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from app._binaries import clean_env, resolve_bin
from app.cd.audio_burn import media_info
from app.cd.burn import burn as burn_image
from app.paths import CACHE_DIR

STAGING_DIR = CACHE_DIR / "mp3-cd-staging"


def _safe(value: str, limit: int = 60) -> str:
    text = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", str(value or ""))
    text = re.sub(r"\s+", " ", text).strip().strip(".")
    return (text or "Unknown")[:limit].strip()


def _run(cmd: list[str], cancel_event, failed_event=None) -> tuple[int, str]:
    proc = subprocess.Popen(
        cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, start_new_session=True, env=clean_env(),
    )
    while proc.poll() is None:
        if cancel_event.is_set() or (failed_event is not None and failed_event.is_set()):
            try:
                os.killpg(proc.pid, 9)
            except OSError:
                pass
            proc.wait()
            if cancel_event.is_set():
                return 1, "Cancelled."
            return 1, "Stopped after another track failed."
        time.sleep(0.2)
    out, err = proc.communicate()
    return proc.returncode or 0, (err or "") + (out or "")


def burn(tracks: list[dict], options: dict, cancel_event, progress, log) -> dict:
    options = options or {}
    device = str(options.get("device") or "")
    if not device:
        return {"ok": False, "error": "No optical drive selected."}
    if not tracks:
        return {"ok": False, "error": "No tracks selected."}
    try:
        from app.cd.data_disc import unmount_disc
        unmount_disc(device)
    except Exception:
        pass
    info = media_info(device)
    if not info.get("ok") or info.get("is_cd") is False:
        return {"ok": False, "error": info.get("error") or "Insert a blank CD-R or CD-RW."}
    if not info.get("blank") and not info.get("rewritable"):
        return {"ok": False, "error": "Non writable disk inserted."}

    try:
        bitrate = int(options.get("bitrate") or 192)
    except (TypeError, ValueError):
        bitrate = 192
    if bitrate not in (128, 192, 256, 320):
        bitrate = 192
    folders = str(options.get("layout") or "flat") == "folders"
    title = _safe(str(options.get("title") or "Aria MP3 CD"), 32)
    try:
        cpu_count = max(1, len(os.sched_getaffinity(0)))
    except Exception:
        cpu_count = max(1, os.cpu_count() or 1)
    try:
        workers = int(options.get("workers") or 1)
    except (TypeError, ValueError):
        workers = 1
    workers = max(1, min(workers, cpu_count, len(tracks)))
    log(f"MP3 CD layout: {'Artist / Album folders' if folders else 'Flat files'} · {bitrate} kbps")
    log(f"Encoding with {workers} worker(s)")

    STAGING_DIR.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="aria-mp3-cd-", dir=str(STAGING_DIR)))
    image = work.parent / f"{work.name}.iso"
    try:
        ffmpeg = resolve_bin("ffmpeg")
        total = len(tracks)
        completed = 0
        completed_lock = threading.Lock()
        error_lock = threading.Lock()
        notify_lock = threading.Lock()
        first_error = ""
        failed_event = threading.Event()

        def emit_progress(info: dict) -> None:
            with notify_lock:
                progress(info)

        def emit_log(line: str) -> None:
            with notify_lock:
                log(line)

        def fail(index: int, message: str) -> None:
            nonlocal first_error
            with error_lock:
                if not first_error:
                    first_error = message
            failed_event.set()
            emit_log(message)

        def encode_one(index: int, track: dict) -> None:
            nonlocal completed
            if cancel_event.is_set() or failed_event.is_set():
                return
            source = Path(str(track.get("file_path") or ""))
            if not source.is_file():
                fail(index, f"Source file missing: {source}")
                return
            meta_artist = str(track.get("artist") or "")
            meta_title = str(track.get("title") or f"Track {index}")
            artist = _safe(meta_artist or "Unknown Artist", 40)
            album = _safe(str(track.get("album") or "Unknown Album"), 40)
            song_title = _safe(meta_title, 50)
            folder = work
            if folders:
                folder = work / artist / album
                folder.mkdir(parents=True, exist_ok=True)
            filename = (f"{index:02d} - {song_title}.mp3" if folders
                        else f"{index:02d} - {artist} - {song_title}.mp3")
            dest = folder / filename
            emit_log(f"Encoding {index}/{total}: {song_title}")
            cover = None
            cover_value = str(track.get("cover_art_path") or "").strip()
            if cover_value and cover_value != "not-found":
                candidate = Path(cover_value)
                if candidate.is_file():
                    cover = candidate
            cmd = [ffmpeg, "-nostdin", "-y", "-i", str(source)]
            if cover:
                cmd += ["-i", str(cover)]
            cmd += ["-map", "0:a:0"]
            if cover:
                cmd += [
                    "-map", "1:v:0",
                    "-c:v", "copy",
                    "-disposition:v:0", "attached_pic",
                ]
            cmd += [
                "-map_metadata", "0", "-id3v2_version", "3", "-write_id3v1", "1",
                "-codec:a", "libmp3lame", "-b:a", f"{bitrate}k",
                "-ar", "44100", "-ac", "2",
            ]
            album_value = str(track.get("album") or "").strip()
            album_artist = (
                str(track.get("album_artist") or "").strip()
                or str(options.get("artist") or "").strip()
                or meta_artist
            )
            track_num = track.get("track_num")
            try:
                track_num = int(track_num)
            except (TypeError, ValueError):
                track_num = index
            if track_num <= 0:
                track_num = index
            disc_num = track.get("disc_num")
            try:
                disc_num = int(disc_num)
            except (TypeError, ValueError):
                disc_num = 0
            year = track.get("year")
            try:
                year_value = str(int(year)) if int(year) > 0 else ""
            except (TypeError, ValueError):
                year_value = str(year or "").strip()
            genre_value = str(track.get("genre") or "").strip()
            key_value = str(track.get("key_signature") or track.get("key") or "").strip()
            bpm_value = ""
            try:
                bpm_num = float(track.get("bpm") or 0)
                if bpm_num > 0:
                    bpm_value = str(int(round(bpm_num)))
            except (TypeError, ValueError):
                pass

            tags = {
                "title": meta_title,
                "artist": meta_artist,
                "album": album_value,
                "album_artist": album_artist,
                "track": str(track_num),
                "disc": str(disc_num) if disc_num > 0 else "",
                "date": year_value,
                "genre": genre_value,
                "TBPM": bpm_value,
                "TKEY": key_value,
            }
            for tag_name, tag_value in tags.items():
                if tag_value:
                    cmd += ["-metadata", f"{tag_name}={tag_value}"]
            cmd.append(str(dest))
            code, output = _run(cmd, cancel_event, failed_event)
            if cancel_event.is_set() or failed_event.is_set():
                return
            if code != 0 or not dest.is_file():
                fail(index, f"Could not encode track {index}: {output[-600:]}")
                return
            with completed_lock:
                completed += 1
                done = completed
            emit_progress({"phase": "prepare", "percent": 5 + int(done / total * 55)})

        emit_progress({"phase": "prepare", "percent": 5})
        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="mp3-encode") as executor:
            futures = [executor.submit(encode_one, index, track)
                       for index, track in enumerate(tracks, start=1)]
            for future in as_completed(futures):
                try:
                    future.result()
                except Exception as exc:
                    with error_lock:
                        if not first_error:
                            first_error = f"Encoding worker failed: {exc}"
                    failed_event.set()
        if cancel_event.is_set():
            return {"ok": False, "cancelled": True}
        if first_error:
            return {"ok": False, "error": first_error}

        progress({"phase": "image", "percent": 62})
        log("Building MP3 CD filesystem…")
        proc = subprocess.run([
            resolve_bin("xorriso"), "-as", "mkisofs",
            "-iso-level", "2", "-J", "-joliet-long",
            "-V", title, "-o", str(image), str(work),
        ], capture_output=True, text=True, env=clean_env())
        if cancel_event.is_set():
            return {"ok": False, "cancelled": True}
        if proc.returncode != 0 or not image.is_file():
            return {"ok": False, "error": ((proc.stderr or "") + (proc.stdout or "")).strip()[-800:]}

        result = burn_image(str(image), {**options, "image": str(image)},
                            cancel_event, progress, log)
        result["tracks"] = len(tracks)
        result["format"] = "mp3"
        result["bitrate"] = bitrate
        result["layout"] = "folders" if folders else "flat"
        return result
    finally:
        shutil.rmtree(work, ignore_errors=True)
        try:
            image.unlink(missing_ok=True)
        except OSError:
            pass
