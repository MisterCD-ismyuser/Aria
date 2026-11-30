"""Optical disc burning: blank-media checks, ISO burn, and verification."""

from __future__ import annotations

import os
import re
import subprocess
import time
from pathlib import Path

from app._binaries import clean_env, resolve_bin
from app.paths import CACHE_DIR
from app.cd.detect import eject_drive

BLOCK_BYTES = 2048
STAGING_DIR = CACHE_DIR / "cd-staging"


def list_images(output_dir: str) -> list[dict]:
    root = Path(str(output_dir or "")).expanduser()
    if not root.is_dir():
        return []
    images = []
    try:
        for path in root.glob("*.iso"):
            if not path.is_file():
                continue
            stat = path.stat()
            images.append({
                "name": path.name,
                "path": str(path),
                "size": stat.st_size,
                "mtime": stat.st_mtime,
            })
    except OSError:
        pass
    images.sort(key=lambda item: item["mtime"], reverse=True)
    return images


def _parse_media(text: str) -> dict:
    current = ""
    status = ""
    readable_blocks = 0
    writable_blocks = 0
    overall_blocks = 0
    for line in text.splitlines():
        if line.startswith("Media current:"):
            current = line.split(":", 1)[1].strip()
        elif line.startswith("Media status"):
            status = line.split(":", 1)[1].strip()
        elif line.startswith("Media blocks"):
            match = re.search(
                r"(\d+) readable\s*,\s*(\d+) writable\s*,\s*(\d+) overall",
                line,
            )
            if match:
                readable_blocks, writable_blocks, overall_blocks = (
                    int(match.group(1)),
                    int(match.group(2)),
                    int(match.group(3)),
                )
    blank = "blank" in status.lower()
    upper = current.upper()
    rewritable = "RW" in upper or "RE" in upper
    writable = blank or rewritable
    return {
        "media": current,
        "status": status,
        "is_blank": blank,
        "blank": blank,
        "rewritable": rewritable,
        "writable": writable,
        "readable_blocks": readable_blocks,
        "writable_blocks": writable_blocks,
        "overall_blocks": overall_blocks,
        "readable_bytes": readable_blocks * BLOCK_BYTES,
        "writable_bytes": writable_blocks * BLOCK_BYTES,
        "capacity_bytes": writable_blocks * BLOCK_BYTES,
    }


def media_info(device: str) -> dict:
    """Read blank/capacity information from an optical drive."""
    cmd = [resolve_bin("xorriso"), "-as", "cdrecord", f"dev={device}", "-toc"]
    try:
        proc = subprocess.run(
            cmd, capture_output=True, text=True, timeout=30, env=clean_env(),
        )
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    text = (proc.stdout or "") + (proc.stderr or "")
    info = _parse_media(text)
    if proc.returncode != 0:
        info["ok"] = False
        info["error"] = text.strip()[-600:] or f"xorriso exited {proc.returncode}"
        return info
    if not info["media"]:
        info["ok"] = False
        info["error"] = text.strip()[-600:] or "No media information."
        return info
    info["ok"] = True
    return info


def _run_burn(cmd: list[str], cancel_event, progress, log) -> tuple[int, str]:
    proc = subprocess.Popen(
        cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, start_new_session=True, env=clean_env(),
    )
    progress({"phase": "burn", "percent": 20, "volume": 1, "total": 1})
    while proc.poll() is None:
        if cancel_event.is_set():
            try:
                os.killpg(proc.pid, 9)
            except OSError:
                pass
            proc.wait()
            return 1, "Burn cancelled."
        time.sleep(0.2)
    _out, err = proc.communicate()
    text = (err or "") + (_out or "")
    for line in text.splitlines():
        if line.strip():
            log(line.rstrip()[:500])
    return proc.returncode or 0, text


def _verify(image: Path, device: str) -> tuple[bool, str]:
    info = media_info(device)
    if not info.get("ok"):
        return False, info.get("error", "Could not read disc for verification.")
    expected = image.stat().st_size
    actual = int(info.get("readable_bytes") or 0)
    if actual <= 0:
        return False, "Disc reported no readable data after burn."
    if actual < expected - 1024 * 1024:
        return False, (
            f"Verification failed: disc has {actual} bytes, "
            f"expected about {expected} bytes."
        )
    return True, "Disc readable and size matches."



def burn_backup(selection: list[dict], options: dict, cancel_event, continue_event,
               progress, log) -> dict:
    """Create Music Backup ISOs, then burn each to blank optical media."""
    from app.cd.backup import backup as create_backup

    options = dict(options or {})
    keep_images = bool(options.get("keep_images"))
    staged = not str(options.get("output_dir") or "").strip()
    print(f"[CD] burn_backup start selection={len(selection)} staged={staged} "
          f"device={options.get('device', '')}", flush=True)
    if staged:
        STAGING_DIR.mkdir(parents=True, exist_ok=True)
        for old in STAGING_DIR.glob("*.iso"):
            try:
                old.unlink()
            except OSError:
                pass
        options["output_dir"] = str(STAGING_DIR)
        log(f"Using temporary staging folder: {STAGING_DIR}")
    progress({"phase": "prepare", "percent": 5, "volume": 1, "total": 1})
    result = create_backup(selection, options, cancel_event, progress, log)
    print(f"[CD] burn_backup image result ok={result.get('ok')} "
          f"images={len(result.get('images') or [])} "
          f"error={result.get('error', '')!r}", flush=True)
    if cancel_event.is_set():
        return {"ok": False, "cancelled": True}
    if not result.get("ok"):
        return result
    images = result.get("images") or []
    if not images:
        return {"ok": False, "error": "No backup images were created."}
    device = str(options.get("device") or "")
    if not device:
        return {"ok": False, "error": "No optical drive selected."}

    total = len(images)
    burned = 0
    for index, image in enumerate(images):
        if cancel_event.is_set():
            return {"ok": False, "cancelled": True}

        while True:
            if cancel_event.is_set():
                return {"ok": False, "cancelled": True}
            info = media_info(device)
            if info.get("ok") and info.get("is_blank"):
                break
            progress({
                "phase": "insert_disc",
                "volume": index + 1,
                "total": total,
                "percent": int(index / total * 100),
            })
            continue_event.clear()
            while not continue_event.wait(0.2):
                if cancel_event.is_set():
                    return {"ok": False, "cancelled": True}

        burn_result = burn(image, options, cancel_event, progress, log)
        if cancel_event.is_set() or burn_result.get("cancelled"):
            return {"ok": False, "cancelled": True}
        if not burn_result.get("ok"):
            burn_result.setdefault("images", images)
            burn_result.setdefault("burned", burned)
            burn_result.setdefault("volumes", total)
            return burn_result
        burned += 1

        if index < total - 1:
            progress({
                "phase": "insert_disc",
                "volume": index + 2,
                "total": total,
                "percent": int((index + 1) / total * 100),
            })
            continue_event.clear()
            while not continue_event.wait(0.2):
                if cancel_event.is_set():
                    return {"ok": False, "cancelled": True}

    if staged and not keep_images:
        for image in images:
            try:
                Path(image).unlink(missing_ok=True)
            except OSError:
                pass
        try:
            STAGING_DIR.rmdir()
        except OSError:
            pass
        log("Temporary staging ISOs removed.")

    return {
        "ok": True,
        "images": images,
        "burned": burned,
        "volumes": total,
        "media": result.get("media"),
        "staged": staged,
    }

def _blank_disc(device: str, cancel_event, progress, log) -> tuple[bool, str]:
    progress({"phase": "blank", "percent": 8, "volume": 1, "total": 1})
    cmd = [resolve_bin("xorriso"), "-as", "cdrecord", f"dev={device}",
           "-v", "blank=fast"]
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
            return False, "Cancelled."
        time.sleep(0.2)
    out, err = proc.communicate()
    text = (err or "") + (out or "")
    for line in text.splitlines():
        if line.strip():
            log(line.rstrip()[:500])
    return (proc.returncode or 0) == 0, text


def burn(image_path: str, options: dict, cancel_event, progress, log) -> dict:
    """Burn one ISO image to blank optical media."""
    options = options or {}
    image = Path(str(options.get("image") or image_path or "")).expanduser()
    if not image.is_file():
        return {"ok": False, "error": f"Image not found: {image}"}
    device = str(options.get("device") or "")
    if not device:
        return {"ok": False, "error": "No optical drive selected."}
    progress({"phase": "prepare", "percent": 5, "volume": 1, "total": 1})
    try:
        from app.cd.data_disc import mount_point, unmount_disc
        unmount_disc(device)
        if mount_point(device):
            return {
                "ok": False,
                "error": "The drive is still mounted. Unmount it and try again.",
            }
    except Exception:
        pass
    info = media_info(device)
    if not info.get("ok"):
        return {"ok": False, "error": info.get("error", "Could not read drive.")}
    if not info.get("is_blank"):
        if not info.get("rewritable"):
            return {"ok": False, "error": "Non writable disk inserted."}
        log("Erasing rewritable disc…")
        ok, output = _blank_disc(device, cancel_event, progress, log)
        if cancel_event.is_set():
            return {"ok": False, "cancelled": True}
        if not ok:
            return {"ok": False, "error": (output or "Could not erase the disc.")[-800:]}
        info = media_info(device)
        if not info.get("ok") or not info.get("is_blank"):
            return {"ok": False, "error": "The rewritable disc could not be erased."}
    capacity = int(info.get("capacity_bytes") or 0)
    image_size = image.stat().st_size
    if capacity and image_size > capacity + 1024 * 1024:
        return {
            "ok": False,
            "error": (
                f"Image is {image_size} bytes; disc capacity is {capacity} bytes."
            ),
        }

    cmd = [
        resolve_bin("xorriso"), "-as", "cdrecord",
        f"dev={device}", "-v", "-dao",
    ]
    speed = str(options.get("speed") or "auto")
    if speed not in ("auto", "0", ""):
        cmd.append(f"speed={speed}")
    if options.get("dummy"):
        cmd.append("-dummy")
    cmd.append(str(image))

    log(f"Burning {image.name} to {info.get('media') or device}")
    progress({"phase": "burn", "percent": 20, "volume": 1, "total": 1})
    code, output = _run_burn(cmd, cancel_event, progress, log)
    if cancel_event.is_set():
        return {"ok": False, "cancelled": True}
    if code != 0:
        tail = output.strip().splitlines()[-8:]
        return {"ok": False, "error": "\n".join(tail).strip()[-800:]}

    verified = False
    if options.get("verify", True):
        progress({"phase": "verify", "percent": 80, "volume": 1, "total": 1})
        verified, message = _verify(image, device)
        log(message)
        if not verified:
            return {"ok": False, "error": message, "verified": False}

    if options.get("eject", True):
        try:
            eject_result = eject_drive(device)
            if eject_result.get("ok"):
                log("Disk ejected.")
            else:
                log(f"Could not eject disk: {eject_result.get('error') or 'unknown error'}")
        except Exception as exc:
            log(f"Could not eject disk: {exc}")

    progress({"phase": "done", "percent": 100, "volume": 1, "total": 1})
    return {
        "ok": True,
        "image": str(image),
        "media": info.get("media"),
        "verified": verified,
        "capacity_bytes": capacity,
    }
