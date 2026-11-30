"""Mount and inspect data discs that contain playable audio files."""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
from pathlib import Path

from app.paths import CACHE_DIR

AUDIO_EXTS = {
    ".mp3", ".flac", ".wav", ".m4a", ".aac", ".ogg", ".oga",
    ".opus", ".wma", ".aiff", ".aif", ".alac", ".ape",
    ".tta", ".tak", ".wv", ".mka", ".w64", ".caf",
    ".mp1", ".mp2", ".spx", ".dsf",
}


def _run(cmd: list[str], timeout: int = 30) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


def mount_point(device: str) -> str:
    try:
        proc = _run(["findmnt", "-n", "-o", "TARGET", "-S", device], timeout=10)
    except Exception:
        return ""
    if proc.returncode != 0:
        return ""
    for line in (proc.stdout or "").splitlines():
        target = line.strip()
        if target:
            return target
    return ""


def mount_disc(device: str) -> tuple[str, str]:
    device = str(device or "")
    if not device.startswith("/dev/"):
        return "", "Invalid optical drive."
    mounted = mount_point(device)
    if mounted:
        return mounted, ""
    udisksctl = shutil.which("udisksctl")
    if not udisksctl:
        return "", "Could not mount the disk (udisksctl is unavailable)."
    try:
        proc = _run([udisksctl, "mount", "-b", device, "--no-user-interaction"])
    except Exception as exc:
        return "", f"Could not mount the disk: {exc}"
    mounted = mount_point(device)
    if mounted:
        return mounted, ""
    message = ((proc.stderr or "") + (proc.stdout or "")).strip()
    return "", message[-500:] or "Could not mount the disk."


def unmount_disc(device: str) -> bool:
    device = str(device or "")
    if not mount_point(device):
        return True
    udisksctl = shutil.which("udisksctl")
    if not udisksctl:
        return False
    for args in (
        [udisksctl, "unmount", "-b", device, "--no-user-interaction"],
        [udisksctl, "unmount", "-b", device, "--force", "--no-user-interaction"],
    ):
        try:
            _run(args)
        except Exception:
            pass
        if not mount_point(device):
            return True
    return False


def _natural_key(value: str):
    return tuple(
        (True, int(part)) if part.isdigit() else (False, part.casefold())
        for part in re.split(r"(\d+)", value)
        if part != ""
    )


def _clean_title(name: str) -> str:
    stem = Path(name).stem
    cleaned = re.sub(r"^\s*\d+\s*[-._ ]+\s*", "", stem).strip()
    return cleaned or stem



def _syncsafe(data: bytes) -> int:
    if len(data) < 4:
        return 0
    return (
        ((data[0] & 0x7F) << 21)
        | ((data[1] & 0x7F) << 14)
        | ((data[2] & 0x7F) << 7)
        | (data[3] & 0x7F)
    )


def _decode_id3_text(data: bytes) -> str:
    if not data:
        return ""
    encoding = data[0]
    body = data[1:]
    try:
        if encoding == 0:
            text = body.decode("latin-1", errors="replace")
        elif encoding == 1:
            text = body.decode("utf-16", errors="replace")
        elif encoding == 2:
            text = body.decode("utf-16-be", errors="replace")
        else:
            text = body.decode("utf-8", errors="replace")
    except Exception:
        return ""
    return text.replace("\x00", "").strip()


def _first_int(value: str) -> int:
    match = re.match(r"\s*(\d+)", str(value or ""))
    return int(match.group(1)) if match else 0


def _decode_apic(body: bytes) -> tuple[bytes, str, int] | None:
    if len(body) < 4:
        return None
    encoding = body[0]
    pos = 1
    mime_end = body.find(b"\x00", pos)
    if mime_end < 0:
        return None
    mime = body[pos:mime_end].decode("latin-1", errors="replace").lower()
    pos = mime_end + 1
    if pos >= len(body):
        return None
    picture_type = body[pos]
    pos += 1
    if encoding in (1, 2):
        while pos + 1 < len(body) and not (body[pos] == 0 and body[pos + 1] == 0):
            pos += 2
        pos = min(len(body), pos + 2)
    else:
        end = body.find(b"\x00", pos)
        pos = len(body) if end < 0 else end + 1
    data = body[pos:]
    if not data:
        return None
    if "png" in mime:
        ext = ".png"
    elif "jpeg" in mime or "jpg" in mime:
        ext = ".jpg"
    elif "webp" in mime:
        ext = ".webp"
    else:
        ext = ".img"
    return data, ext, picture_type


def _save_cover(data: bytes, ext: str) -> str:
    folder = CACHE_DIR / "cd-art"
    folder.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha1(data).hexdigest()[:20]
    path = folder / f"{digest}{ext}"
    if not path.is_file():
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_bytes(data)
        tmp.replace(path)
    return str(path)


def _read_mp3_tags(path: Path, extract_cover: bool = False) -> dict:
    tags: dict = {}
    try:
        with path.open("rb") as handle:
            head = handle.read(10)
            if head[:3] == b"ID3" and len(head) == 10:
                version = head[3]
                tag_size = _syncsafe(head[6:10])
                tag_end = handle.tell() + tag_size
                frame_map = {
                    "TIT2": "title", "TPE1": "artist", "TALB": "album",
                    "TPE2": "album_artist", "TRCK": "track_num",
                    "TPOS": "disc_num", "TDRC": "year", "TYER": "year",
                    "TCON": "genre", "TBPM": "bpm", "TKEY": "key",
                }
                while handle.tell() + 10 <= tag_end:
                    header = handle.read(10)
                    if len(header) < 10:
                        break
                    frame_id = header[:4].decode("latin-1", errors="replace")
                    if not frame_id.strip("\x00"):
                        break
                    if version == 4:
                        frame_size = _syncsafe(header[4:8])
                    else:
                        frame_size = int.from_bytes(header[4:8], "big")
                    if frame_size <= 0 or handle.tell() + frame_size > tag_end:
                        break
                    key = frame_map.get(frame_id)
                    if key:
                        value = _decode_id3_text(handle.read(frame_size))
                        if value:
                            tags[key] = value
                    elif frame_id == "APIC" and extract_cover:
                        cover = _decode_apic(handle.read(frame_size))
                        if cover:
                            data, ext, picture_type = cover
                            if picture_type == 3 or "__cover_data" not in tags:
                                tags["__cover_data"] = data
                                tags["__cover_ext"] = ext
                    else:
                        handle.seek(frame_size, os.SEEK_CUR)
            if not tags.get("album") or not tags.get("title"):
                try:
                    handle.seek(-128, os.SEEK_END)
                    v1 = handle.read(128)
                except OSError:
                    v1 = b""
                if v1[:3] == b"TAG":
                    def v1_text(start: int, end: int) -> str:
                        return v1[start:end].split(b"\x00", 1)[0].decode("latin-1", errors="replace").strip()
                    tags.setdefault("title", v1_text(3, 33))
                    tags.setdefault("artist", v1_text(33, 63))
                    tags.setdefault("album", v1_text(63, 93))
                    year = v1_text(93, 97)
                    if year:
                        tags.setdefault("year", year)
                    if v1[125] == 0 and v1[126]:
                        tags.setdefault("track_num", str(v1[126]))
    except Exception:
        return {}
    return {key: value for key, value in tags.items() if value}


_VORBIS_TAG_MAP = {
    "title": "title",
    "artist": "artist",
    "album": "album",
    "albumartist": "album_artist",
    "album artist": "album_artist",
    "tracknumber": "track_num",
    "track": "track_num",
    "discnumber": "disc_num",
    "disc": "disc_num",
    "date": "year",
    "year": "year",
    "genre": "genre",
    "bpm": "bpm",
    "key": "key",
    "initialkey": "key",
}


def _parse_vorbis_comments(data: bytes) -> dict:
    tags: dict = {}
    try:
        pos = 0
        vendor_len = int.from_bytes(data[pos:pos + 4], "little")
        pos += 4 + vendor_len
        count = int.from_bytes(data[pos:pos + 4], "little")
        pos += 4
        for _ in range(max(0, count)):
            length = int.from_bytes(data[pos:pos + 4], "little")
            pos += 4
            entry = data[pos:pos + length].decode("utf-8", errors="replace")
            pos += length
            if "=" not in entry:
                continue
            key, value = entry.split("=", 1)
            mapped = _VORBIS_TAG_MAP.get(key.strip().lower())
            value = value.strip()
            if mapped and value:
                tags.setdefault(mapped, value)
    except Exception:
        return {}
    return tags


def _read_flac_tags(path: Path) -> dict:
    """Read Vorbis comments from a FLAC metadata block."""
    try:
        with path.open("rb") as handle:
            if handle.read(4) != b"fLaC":
                return {}
            while True:
                header = handle.read(4)
                if len(header) < 4:
                    break
                last = bool(header[0] & 0x80)
                block_type = header[0] & 0x7F
                length = int.from_bytes(header[1:4], "big")
                if block_type == 4:
                    return _parse_vorbis_comments(handle.read(length))
                handle.seek(length, os.SEEK_CUR)
                if last:
                    break
    except Exception:
        return {}
    return {}


_COVER_NAMES = {
    "cover.jpg", "cover.jpeg", "cover.png",
    "folder.jpg", "folder.jpeg", "folder.png",
    "front.jpg", "front.jpeg", "front.png",
    "album.jpg", "album.jpeg", "album.png",
    "albumart.jpg", "albumart.jpeg", "albumart.png",
    "artwork.jpg", "artwork.jpeg", "artwork.png",
}
_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp"}


def _local_cover(folder: Path) -> str:
    """Find a cover image stored beside the audio files."""
    try:
        images: list[Path] = []
        by_name: dict[str, Path] = {}
        for entry in folder.iterdir():
            if not entry.is_file() or entry.suffix.lower() not in _IMAGE_EXTS:
                continue
            images.append(entry)
            by_name.setdefault(entry.name.casefold(), entry)
    except OSError:
        return ""
    for name in _COVER_NAMES:
        found = by_name.get(name)
        if found:
            return str(found)
    if not images:
        return ""
    try:
        images.sort(key=lambda item: item.stat().st_size, reverse=True)
    except OSError:
        pass
    return str(images[0])


def _parse_flac_picture(data: bytes) -> tuple[bytes, str] | None:
    try:
        mime_len = int.from_bytes(data[4:8], "big")
        pos = 8
        mime = data[pos:pos + mime_len].decode("latin-1", errors="replace").lower()
        pos += mime_len
        desc_len = int.from_bytes(data[pos:pos + 4], "big")
        pos += 4 + desc_len
        pos += 16  # width, height, depth, colors
        data_len = int.from_bytes(data[pos:pos + 4], "big")
        pos += 4
        picture = data[pos:pos + data_len]
        if not picture:
            return None
        if "png" in mime:
            ext = ".png"
        elif "webp" in mime:
            ext = ".webp"
        elif "jpeg" in mime or "jpg" in mime:
            ext = ".jpg"
        else:
            ext = ".img"
        return picture, ext
    except Exception:
        return None


def _read_flac_cover(path: Path) -> tuple[bytes, str] | None:
    try:
        with path.open("rb") as handle:
            if handle.read(4) != b"fLaC":
                return None
            while True:
                header = handle.read(4)
                if len(header) < 4:
                    break
                last = bool(header[0] & 0x80)
                block_type = header[0] & 0x7F
                length = int.from_bytes(header[1:4], "big")
                if block_type == 6:
                    return _parse_flac_picture(handle.read(length))
                handle.seek(length, os.SEEK_CUR)
                if last:
                    break
    except Exception:
        return None
    return None


def extract_covers(files: list[dict], cancel_event=None) -> dict:
    groups: dict[str, list[dict]] = {}
    for item in files or []:
        path = Path(str(item.get("path") or ""))
        if not path.name:
            continue
        groups.setdefault(str(path.parent), []).append(item)

    covers: dict = {}
    for folder_text, group in groups.items():
        if cancel_event is not None and cancel_event.is_set():
            return covers
        folder = Path(folder_text)
        cover_path = _local_cover(folder)
        if not cover_path:
            for item in group:
                if cancel_event is not None and cancel_event.is_set():
                    return covers
                path = Path(str(item.get("path") or ""))
                suffix = path.suffix.lower()
                data: bytes | bytearray = b""
                ext = ".jpg"
                try:
                    if suffix == ".mp3":
                        tags = _read_mp3_tags(path, extract_cover=True)
                        data = tags.get("__cover_data") or b""
                        ext = str(tags.get("__cover_ext") or ".jpg")
                    elif suffix == ".flac":
                        picture = _read_flac_cover(path)
                        if picture:
                            data, ext = picture
                except Exception:
                    continue
                if not isinstance(data, (bytes, bytearray)) or not data:
                    continue
                try:
                    cover_path = _save_cover(bytes(data), ext)
                except Exception:
                    cover_path = ""
                break
        if not cover_path:
            continue
        for item in group:
            rel_path = str(item.get("rel_path") or "")
            if rel_path:
                covers[rel_path] = cover_path
    return covers


def _file_entry(root: Path, path: Path, extract_cover: bool = False) -> dict:
    rel = path.relative_to(root)
    dirs = list(rel.parts[:-1])
    artist = ""
    album = ""
    if len(dirs) >= 2:
        artist = dirs[0]
        album = dirs[-1]
    elif len(dirs) == 1:
        album = dirs[0]
    title = _clean_title(path.name)
    suffix = path.suffix.lower()
    if suffix == ".mp3":
        tags = _read_mp3_tags(path, extract_cover=extract_cover)
    elif suffix == ".flac":
        tags = _read_flac_tags(path)
    else:
        tags = {}
    cover_data = tags.pop("__cover_data", b"")
    cover_ext = str(tags.pop("__cover_ext", ".jpg") or ".jpg")
    cover_path = ""
    if cover_data:
        try:
            cover_path = _save_cover(cover_data, cover_ext)
        except Exception:
            cover_path = ""
    title = str(tags.get("title") or title)
    artist = str(tags.get("artist") or artist)
    album = str(tags.get("album") or album)
    if not artist and " - " in title:
        left, right = title.split(" - ", 1)
        if left.strip() and right.strip():
            artist, title = left.strip(), right.strip()
    try:
        size = path.stat().st_size
    except OSError:
        size = 0
    track_num = _first_int(str(tags.get("track_num") or ""))
    disc_num = _first_int(str(tags.get("disc_num") or ""))
    year = _first_int(str(tags.get("year") or ""))
    return {
        "path": str(path),
        "rel_path": rel.as_posix(),
        "name": path.name,
        "title": title,
        "artist": artist,
        "album": album,
        "album_artist": str(tags.get("album_artist") or ""),
        "track_num": track_num,
        "disc_num": disc_num,
        "year": year,
        "genre": str(tags.get("genre") or ""),
        "bpm": str(tags.get("bpm") or ""),
        "key_signature": str(tags.get("key") or ""),
        "cover_art_path": cover_path,
        "size": size,
        "duration_ms": 0,
    }


def scan_audio(device: str, limit: int = 5000, include_covers: bool = False,
               cancel_event=None) -> dict:
    root_text, error = mount_disc(device)
    if not root_text:
        return {"ok": False, "error": error or "Could not mount the disk."}
    root = Path(root_text)
    files: list[dict] = []
    try:
        for current, dirs, names in os.walk(root):
            if cancel_event is not None and cancel_event.is_set():
                return {"ok": False, "cancelled": True, "files": []}
            dirs[:] = sorted(
                [d for d in dirs if not d.startswith(".")],
                key=_natural_key,
            )
            for name in names:
                if cancel_event is not None and cancel_event.is_set():
                    return {"ok": False, "cancelled": True, "files": []}
                if name.startswith("."):
                    continue
                if Path(name).suffix.lower() not in AUDIO_EXTS:
                    continue
                path = Path(current) / name
                try:
                    if not path.is_file():
                        continue
                except OSError:
                    continue
                files.append(_file_entry(root, path, include_covers))
                if len(files) >= limit:
                    break
            if len(files) >= limit:
                break
    except Exception as exc:
        return {"ok": False, "error": str(exc), "mount_point": str(root)}
    files.sort(key=lambda item: _natural_key(item["rel_path"]))
    return {
        "ok": True,
        "mount_point": str(root),
        "count": len(files),
        "files": files,
        "backup": (root / "aria-backup.json").is_file(),
    }
