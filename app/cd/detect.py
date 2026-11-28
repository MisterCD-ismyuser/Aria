"""Optical drive, media, and audio-CD TOC detection (Linux).

Uses the kernel cdrom ioctls directly so drive detection works in the
AppImage without bundling libcdio. libcdio/paranoia is still used later for
ripping. Every probe is best-effort: a missing drive, a dead drive, or a
permission problem must return a readable error instead of raising.
"""

from __future__ import annotations

import fcntl
import os
import re
import shutil
import struct
import subprocess
import time
from pathlib import Path

from app._binaries import clean_env

from .discid import compute_disc_id

SYS_BLOCK = Path("/sys/block")
DEV_DIR = Path("/dev")

# linux/cdrom.h
CDROMREADTOCHDR = 0x5305
CDROMREADTOCENTRY = 0x5306
CDROMEJECT = 0x5309
CDROM_LOCKDOOR = 0x5329
CDROM_DRIVE_STATUS = 0x5326
CDROM_DISC_STATUS = 0x5327

CDROM_LBA = 0x01
CDROM_LEADOUT = 0xAA
CDROM_DATA_TRACK = 0x04

CDS_NO_INFO = 0
CDS_NO_DISC = 1
CDS_TRAY_OPEN = 2
CDS_DRIVE_NOT_READY = 3
CDS_DISC_OK = 4

CDS_AUDIO = 100
CDS_DATA_1 = 101
CDS_DATA_2 = 102
CDS_XA_2_1 = 103
CDS_XA_2_2 = 104
CDS_MIXED = 105

_DISC_KINDS = {
    CDS_AUDIO: "audio",
    CDS_DATA_1: "data",
    CDS_DATA_2: "data",
    CDS_XA_2_1: "data",
    CDS_XA_2_2: "data",
    CDS_MIXED: "mixed",
}

_DRIVE_STATUS_NAMES = {
    CDS_NO_INFO: "unknown",
    CDS_NO_DISC: "no-disc",
    CDS_TRAY_OPEN: "tray-open",
    CDS_DRIVE_NOT_READY: "not-ready",
    CDS_DISC_OK: "ready",
}


def _read_text(path: Path, default: str = "") -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return default


def _read_int(path: Path, default: int = 0) -> int:
    try:
        return int(_read_text(path) or default)
    except (TypeError, ValueError):
        return default


def _natural_key(name: str):
    match = re.search(r"(\d+)$", name)
    if not match:
        return (name, -1)
    return (name[: match.start()], int(match.group(1)))


def _drive_names() -> list[str]:
    names: set[str] = set()
    try:
        for entry in SYS_BLOCK.glob("sr*"):
            if entry.is_dir():
                names.add(entry.name)
    except OSError:
        pass
    try:
        for entry in DEV_DIR.glob("sr*"):
            try:
                if entry.is_block_device():
                    names.add(entry.name)
            except OSError:
                continue
    except OSError:
        pass
    return sorted(names, key=_natural_key)


def _open_drive(device: str, write: bool = False):
    flags = (os.O_RDWR if write else os.O_RDONLY) | os.O_NONBLOCK
    try:
        return os.open(device, flags)
    except PermissionError:
        if write:
            return os.open(device, os.O_RDONLY | os.O_NONBLOCK)
        raise


def _error_text(exc: OSError) -> str:
    if isinstance(exc, PermissionError):
        return (
            "Permission denied opening the drive. Add your user to the "
            "'cdrom' group and log in again."
        )
    if isinstance(exc, FileNotFoundError):
        return "The optical drive disappeared."
    return f"{type(exc).__name__}: {exc}"


def _ioctl_int(fd: int, request: int) -> int:
    value = fcntl.ioctl(fd, request, 0)
    if isinstance(value, (bytes, bytearray)):
        return int.from_bytes(value, "little", signed=True)
    return int(value)


def _toc_entry(fd: int, track: int) -> tuple[int, int] | None:
    """Return (lba, control) for a TOC track, or None if the ioctl fails."""
    # struct cdrom_tocentry is 12 bytes on 64-bit Linux:
    # track, adr/ctrl, format, pad, int32 lba, datamode, pad.
    buf = bytearray(12)
    buf[0] = track
    buf[2] = CDROM_LBA
    try:
        fcntl.ioctl(fd, CDROMREADTOCENTRY, buf, True)
    except OSError:
        return None
    lba = struct.unpack_from("<i", buf, 4)[0]
    control = (buf[1] >> 4) & 0x0F
    return lba, control


def _read_toc(fd: int) -> tuple[list[dict], int | None, str]:
    """Read the TOC. Returns (tracks, leadout_lba, error)."""
    header = bytearray(2)
    try:
        fcntl.ioctl(fd, CDROMREADTOCHDR, header, True)
    except OSError as exc:
        return [], None, _error_text(exc)

    first, last = header[0], header[1]
    if first == 0 or last < first:
        return [], None, ""

    entries: dict[int, tuple[int, int]] = {}
    for number in range(first, last + 1):
        entry = _toc_entry(fd, number)
        if entry is not None:
            entries[number] = entry

    leadout = _toc_entry(fd, CDROM_LEADOUT)
    leadout_lba = leadout[0] if leadout is not None else None

    ordered = sorted(entries.items())
    tracks: list[dict] = []
    for index, (number, (lba, control)) in enumerate(ordered):
        if index + 1 < len(ordered):
            next_lba = ordered[index + 1][1][0]
        elif leadout_lba is not None:
            next_lba = leadout_lba
        else:
            next_lba = lba
        sectors = max(0, next_lba - lba)
        tracks.append(
            {
                "number": number,
                "start_lba": lba,
                "duration_ms": int(round(sectors * 1000 / 75)),
                "is_audio": (control & CDROM_DATA_TRACK) == 0,
                "title": "",
            }
        )
    return tracks, leadout_lba, ""


def probe_drive(device: str) -> dict:
    """Probe one drive. Never raises; returns error fields on failure."""
    result = {
        "device": device,
        "drive_status": None,
        "drive_status_label": "unknown",
        "has_media": False,
        "media_kind": "unknown",
        "disc_status": None,
        "tracks": [],
        "track_count": 0,
        "audio_track_count": 0,
        "total_duration_ms": 0,
        "leadout_lba": None,
        "disc_id": "",
        "error": "",
        "toc_error": "",
    }
    try:
        fd = _open_drive(device)
    except OSError as exc:
        result["error"] = _error_text(exc)
        return result

    try:
        drive_status = _ioctl_int(fd, CDROM_DRIVE_STATUS)
        result["drive_status"] = drive_status
        result["drive_status_label"] = _DRIVE_STATUS_NAMES.get(
            drive_status, "unknown"
        )
        if drive_status == CDS_NO_DISC:
            result["media_kind"] = "none"
            return result
        if drive_status == CDS_TRAY_OPEN:
            result["media_kind"] = "none"
            return result
        if drive_status != CDS_DISC_OK:
            result["media_kind"] = "none"
            return result

        result["has_media"] = True
        try:
            disc_status = _ioctl_int(fd, CDROM_DISC_STATUS)
            result["disc_status"] = disc_status
            result["media_kind"] = _DISC_KINDS.get(disc_status, "unknown")
        except OSError:
            result["media_kind"] = "unknown"

        tracks, leadout_lba, toc_error = _read_toc(fd)
        result["tracks"] = tracks
        result["leadout_lba"] = leadout_lba
        result["toc_error"] = toc_error
        result["track_count"] = len(tracks)
        result["audio_track_count"] = sum(1 for t in tracks if t["is_audio"])
        result["total_duration_ms"] = sum(t["duration_ms"] for t in tracks)
        all_audio = bool(tracks) and all(t["is_audio"] for t in tracks)
        if (
            tracks
            and leadout_lba is not None
            and (result["media_kind"] == "audio" or (
                result["media_kind"] == "unknown" and all_audio
            ))
        ):
            try:
                result["disc_id"] = compute_disc_id(tracks, leadout_lba)
            except Exception as exc:
                print(f"[CD] disc id failed: {exc}")
        return result
    except OSError as exc:
        result["error"] = _error_text(exc)
        return result
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def is_drive_device(device: str) -> bool:
    """True for a block device under /dev (including /dev/cdrom symlinks)."""
    try:
        path = Path(str(device or ""))
        if not path.exists():
            return False
        resolved = path.resolve()
        return resolved.is_block_device() and str(resolved).startswith("/dev/")
    except OSError:
        return False


def _manual_info(device: str) -> dict:
    path = Path(str(device))
    base = {
        "device": str(path),
        "name": path.name,
        "vendor": "",
        "model": "Manual device",
        "label": "Manual device",
        "removable": True,
        "manual": True,
        "media_size_bytes": 0,
    }
    base.update(probe_drive(str(path)))
    base["device"] = str(path)
    base["name"] = path.name
    base["manual"] = True
    if not base.get("label"):
        base["label"] = "Manual device"
    leadout = base.get("leadout_lba")
    if isinstance(leadout, int) and leadout > 0:
        base["media_size_bytes"] = int(leadout * 2352)
    return base


def _base_info(name: str) -> dict | None:
    sys_dir = SYS_BLOCK / name
    drive_type = _read_int(sys_dir / "device" / "type", -1)
    if drive_type not in (-1, 5):
        return None
    vendor = _read_text(sys_dir / "device" / "vendor")
    model = _read_text(sys_dir / "device" / "model") or _read_text(
        sys_dir / "device" / "name"
    )
    size_512 = _read_int(sys_dir / "size")
    return {
        "device": str(DEV_DIR / name),
        "name": name,
        "vendor": vendor,
        "model": model,
        "label": " ".join(part for part in (vendor, model) if part).strip()
        or name,
        "removable": bool(_read_int(sys_dir / "removable")),
        "sys_size_bytes": size_512 * 512,
    }


def list_drives() -> list[dict]:
    """Return all optical drives with their current media/TOC state."""
    drives: list[dict] = []
    for name in _drive_names():
        base = _base_info(name)
        if base is None:
            continue
        if not base["model"]:
            base["model"] = name
            base["label"] = name
        probe = probe_drive(base["device"])
        sys_size = base.pop("sys_size_bytes", 0)
        base.update(probe)
        base["device"] = str(DEV_DIR / name)
        leadout = base.get("leadout_lba")
        toc_size = int(leadout * 2352) if isinstance(leadout, int) and leadout > 0 else 0
        base["media_size_bytes"] = sys_size or toc_size
        drives.append(base)
    return drives


def status(device: str = "") -> dict:
    """Return drive list plus the selected/active drive for the Disks page.

    A manually selected device is probed and appended even when it is not in
    the auto-detected /sys/block list (e.g. a symlink or nonstandard node).
    """
    drives = list_drives()
    device = str(device or "")
    if device and not any(d["device"] == device for d in drives):
        drives.append(_manual_info(device))
    selected = device if any(d["device"] == device for d in drives) else ""
    if not selected and drives:
        selected = drives[0]["device"]
    active = next((d for d in drives if d["device"] == selected), None)
    return {
        "ok": True,
        "drives": drives,
        "selected": selected,
        "active": active,
    }


def _eject_with_command(device: str) -> dict | None:
    for tool, args in (
        ("eject", [device]),
        ("udisksctl", ["eject", "-b", device]),
    ):
        path = shutil.which(tool)
        if not path:
            continue
        try:
            result = subprocess.run(
                [path, *args],
                capture_output=True,
                text=True,
                timeout=10,
                env=clean_env(),
            )
            if result.returncode == 0:
                print(f"[CD] ejected via {tool}")
                return {"ok": True, "device": device, "method": tool}
            print(f"[CD] {tool} eject failed: {result.stderr.strip()[:300]}")
        except Exception as exc:
            print(f"[CD] {tool} eject failed: {exc}")
    return None


def eject_drive(device: str) -> dict:
    """Eject the tray/media. Returns {"ok": bool, "error": str}."""
    if not device:
        return {"ok": False, "error": "No optical drive selected."}
    if not is_drive_device(device):
        return {"ok": False, "error": "That is not an optical drive device."}

    try:
        from app.cd.data_disc import unmount_disc
        unmount_disc(device)
    except Exception:
        pass

    ioctl_error = ""
    fd = None
    try:
        fd = _open_drive(device, write=True)
        try:
            # Some desktops/drives leave the tray locked after playback.
            fcntl.ioctl(fd, CDROM_LOCKDOOR, 0)
        except OSError:
            pass
        try:
            fcntl.ioctl(fd, CDROMEJECT, 0)
            time.sleep(0.35)
            try:
                state = _ioctl_int(fd, CDROM_DRIVE_STATUS)
            except OSError:
                state = -1
            if state in (CDS_TRAY_OPEN, CDS_NO_DISC):
                print(f"[CD] ejected via ioctl ({state})")
                return {"ok": True, "device": device, "method": "ioctl"}
            ioctl_error = "The drive did not report an open tray."
        except OSError as exc:
            ioctl_error = _error_text(exc)
    except OSError as exc:
        ioctl_error = _error_text(exc)
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass

    fallback = _eject_with_command(device)
    if fallback:
        return fallback
    return {
        "ok": False,
        "error": ioctl_error or "Could not eject the disk.",
    }
