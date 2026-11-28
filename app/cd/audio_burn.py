"""Audio CD (Red Book) burning: WAV preparation, TOC/CD-Text, cdrdao."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

from app._binaries import clean_env, resolve_bin
from app.paths import CACHE_DIR
from app.cd.detect import eject_drive
from app.cd.burn import media_info as optical_media_info

STAGING_DIR = CACHE_DIR / "audio-cd-staging"


def _quote(value: str) -> str:
    return str(value or "").replace("\\", "\\\\").replace('"', '\\"')


def _msf_to_seconds(msf: str) -> float:
    parts = [int(p) for p in msf.split(":")]
    if len(parts) != 3:
        return 0.0
    return parts[0] * 60 + parts[1] + parts[2] / 75.0


def media_info(device: str) -> dict:
    cmd = [resolve_bin("cdrdao"), "disk-info", "--device", device]
    try:
        proc = subprocess.run(
            cmd, capture_output=True, text=True, timeout=20, env=clean_env(),
        )
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    text = (proc.stdout or "") + (proc.stderr or "")
    if proc.returncode != 0:
        return {"ok": False, "error": text.strip()[-600:] or "cdrdao disk-info failed."}
    capacity = 0.0
    capacity_blocks = 0
    blank = False
    media = ""
    saw_cd = False
    for line in text.splitlines():
        if "Total Capacity" in line:
            match = re.search(r"(\d+:\d+:\d+)", line)
            if match:
                capacity = _msf_to_seconds(match.group(1))
            blocks = re.search(r"(\d+) blocks", line)
            if blocks:
                capacity_blocks = int(blocks.group(1))
        if "CD-R empty" in line:
            blank = line.rstrip().lower().endswith("yes")
            saw_cd = True
        if line.startswith("CD-RW") and line.rstrip().lower().endswith("yes"):
            media = "CD-RW"
            saw_cd = True
        elif line.startswith("CD-R medium") and not media:
            media = "CD-R"
            saw_cd = True
    optical = optical_media_info(device)
    optical_type = str(optical.get("media") or "") if optical.get("ok") else ""
    if optical_type and not optical_type.upper().startswith("CD"):
        return {
            "ok": True,
            "is_cd": False,
            "media": optical_type,
            "blank": False,
            "is_blank": False,
            "rewritable": False,
            "writable": False,
            "capacity_seconds": 0,
            "capacity_bytes": 0,
            "capacity_text": "",
            "raw": text,
        }
    if not media and saw_cd:
        media = "CD-R"
    rewritable = media == "CD-RW"
    writable = blank or rewritable
    if not media:
        return {
            "ok": False,
            "is_cd": False,
            "media": optical_type or "Unknown",
            "blank": False,
            "is_blank": False,
            "rewritable": False,
            "writable": False,
            "capacity_seconds": 0,
            "capacity_bytes": 0,
            "capacity_text": "",
            "error": "No blank CD-R or CD-RW detected.",
            "raw": text,
        }
    return {
        "ok": True,
        "is_cd": True,
        "media": media,
        "blank": blank,
        "is_blank": blank,
        "rewritable": rewritable,
        "writable": writable,
        "is_extended": capacity > 80 * 60 + 59,
        "capacity_seconds": capacity,
        "capacity_bytes": capacity_blocks * 2048,
        "capacity_text": f"{int(capacity // 60)}:{int(capacity % 60):02d}",
        "raw": text,
    }


def _run(cmd: list[str], cancel_event, progress, phase: str, percent: int) -> tuple[int, str]:
    progress({"phase": phase, "percent": percent})
    proc = subprocess.Popen(
        cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, start_new_session=True, env=clean_env(),
    )
    while proc.poll() is None:
        if cancel_event.is_set():
            try:
                os.killpg(proc.pid, 9)
            except OSError:
                pass
            proc.wait()
            return 1, "Cancelled."
        time.sleep(0.2)
    out, err = proc.communicate()
    return proc.returncode or 0, (err or "") + (out or "")


def _write_toc(path: Path, tracks: list[dict], wavs: list[Path], options: dict) -> None:
    text_write = bool(options.get("text_write", True))
    lines = ["CD_DA", ""]
    if text_write:
        lines.extend(["CD_TEXT {", "  LANGUAGE_MAP { 0 : EN }", "  LANGUAGE 0 {"])
        title = str(options.get("title") or "").strip()
        performer = str(options.get("artist") or "").strip()
        if title:
            lines.append(f'    TITLE "{_quote(title)}"')
        if performer:
            lines.append(f'    PERFORMER "{_quote(performer)}"')
        lines.extend(["  }", "}", ""])
    for index, (track, wav) in enumerate(zip(tracks, wavs), start=1):
        lines.append("TRACK AUDIO")
        if text_write:
            lines.append("CD_TEXT {")
            lines.append("  LANGUAGE 0 {")
            song_title = str(track.get("title") or f"Track {index}")
            song_artist = str(track.get("artist") or "")
            lines.append(f'    TITLE "{_quote(song_title)}"')
            if song_artist:
                lines.append(f'    PERFORMER "{_quote(song_artist)}"')
            lines.extend(["  }", "}"])
        lines.append(f'FILE "{_quote(str(wav.resolve()))}" 0')
        lines.append("")
    path.write_text("\n".join(lines), encoding="utf-8")


def fmt_duration(ms: int) -> str:
    total = max(0, int(ms) // 1000)
    hours, rem = divmod(total, 3600)
    minutes, seconds = divmod(rem, 60)
    if hours:
        return f"{hours}:{minutes:02d}:{seconds:02d}"
    return f"{minutes}:{seconds:02d}"


def _verify_toc(device: str, expected: int, work: Path) -> tuple[bool, str]:
    toc_path = work / "verify.toc"
    try:
        proc = subprocess.run(
            [resolve_bin("cdrdao"), "read-toc", "--device", device,
             "--fast-toc", str(toc_path)],
            capture_output=True, text=True, timeout=60, env=clean_env(),
        )
    except Exception as exc:
        return False, str(exc)
    if proc.returncode != 0:
        return False, ((proc.stderr or "") + (proc.stdout or "")).strip()[-600:]
    try:
        count = sum(1 for line in toc_path.read_text(encoding="utf-8", errors="replace").splitlines()
                    if line.strip().startswith("TRACK "))
    except Exception as exc:
        return False, str(exc)
    if count != expected:
        return False, f"TOC verification found {count} tracks, expected {expected}."
    return True, "TOC verified."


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
    if not info.get("ok"):
        return {"ok": False, "error": info.get("error", "Could not read drive.")}
    if not info.get("blank"):
        if not info.get("rewritable"):
            return {"ok": False, "error": "Non writable disk inserted."}
        log("Erasing rewritable CD…")
        cmd = [resolve_bin("cdrdao"), "blank", "--device", device,
               "--blank-mode", "minimal"]
        code, output = _run(cmd, cancel_event, progress, "blank", 8)
        if cancel_event.is_set():
            return {"ok": False, "cancelled": True}
        if code != 0:
            return {"ok": False, "error": (output or "Could not erase the disc.")[-800:]}
        info = media_info(device)
        if not info.get("ok") or not info.get("blank"):
            return {"ok": False, "error": "The rewritable CD could not be erased."}
    total_ms = sum(int(t.get("duration_ms") or 0) for t in tracks)
    capacity = float(info.get("capacity_seconds") or 0)
    allow_overburn = bool(options.get("overburn"))
    exceeds = bool(capacity and total_ms / 1000.0 > capacity + 1)
    if exceeds and not allow_overburn:
        return {"ok": False, "error": "The selected tracks exceed the disc capacity."}
    if exceeds:
        cap_label = info.get("capacity_text") or f"{capacity:.0f}s"
        log(f"Overburn enabled: requested {fmt_duration(total_ms)} exceeds {cap_label} capacity")

    STAGING_DIR.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="aria-audio-cd-", dir=str(STAGING_DIR)))
    wavs: list[Path] = []
    try:
        ffmpeg = resolve_bin("ffmpeg")
        for index, track in enumerate(tracks, start=1):
            if cancel_event.is_set():
                return {"ok": False, "cancelled": True}
            source = Path(str(track.get("file_path") or ""))
            if not source.is_file():
                return {"ok": False, "error": f"Source file missing: {source}"}
            wav = work / f"{index:02d}.wav"
            log(f"Preparing {index}/{len(tracks)}: {source.name}")
            code, output = _run([
                ffmpeg, "-nostdin", "-y", "-i", str(source), "-vn",
                "-ac", "2", "-ar", "44100", "-sample_fmt", "s16",
                "-f", "wav", str(wav),
            ], cancel_event, progress, "prepare",
               5 + int((index - 1) / len(tracks) * 55))
            if cancel_event.is_set():
                return {"ok": False, "cancelled": True}
            if code != 0 or not wav.is_file():
                return {"ok": False, "error": f"Could not prepare track {index}: {output[-600:]}"}
            wavs.append(wav)

        toc = work / "audio.toc"
        _write_toc(toc, tracks, wavs, options)
        cmd = [
            resolve_bin("cdrdao"), "write", "--device", device,
            "-n", "--tmpdir", str(work),
        ]
        speed = str(options.get("speed") or "auto")
        if speed not in ("auto", "0", ""):
            cmd.extend(["--speed", speed])
        if exceeds:
            cmd.append("--overburn")
        cmd.append(str(toc))
        log(f"Writing {len(tracks)} audio tracks to {info.get('media') or device}")
        code, output = _run(cmd, cancel_event, progress, "write", 65)
        if cancel_event.is_set():
            return {"ok": False, "cancelled": True}
        if code != 0:
            return {"ok": False, "error": output.strip()[-800:]}

        verified = False
        if options.get("verify", True):
            progress({"phase": "verify", "percent": 90})
            log("Verifying disc TOC…")
            verified, message = _verify_toc(device, len(tracks), work)
            log(message)
            if not verified:
                return {"ok": False, "error": message, "verified": False}

        if options.get("eject", True):
            eject_drive(device)
        progress({"phase": "done", "percent": 100})
        return {
            "ok": True,
            "tracks": len(tracks),
            "duration_ms": total_ms,
            "media": info.get("media"),
            "verified": verified,
        }
    finally:
        shutil.rmtree(work, ignore_errors=True)
