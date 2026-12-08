"""AppImage update checks, verified downloads, and atomic replacement."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import stat
import urllib.parse
import urllib.request
from pathlib import Path

from app import USER_AGENT, __version__
from app.paths import STATE_DIR

_API_ROOT = "https://gitlab.com/api/v4/projects/MisterCD-Linux%2FAria"
_LATEST_URL = f"{_API_ROOT}/releases/permalink/latest"
_RELEASE_URL = _API_ROOT + "/releases/{tag}"
_PROJECT_URL = "https://gitlab.com/MisterCD-Linux/Aria"
_CHUNK = 1024 * 1024
_TIMEOUT = 20


class UpdateError(Exception):
    pass


class UpdateCancelled(Exception):
    pass


def _version_key(value: str) -> tuple[int, int, int, int]:
    parts = [int(p) for p in re.findall(r"\d+", str(value or ""))[:4]]
    while len(parts) < 4:
        parts.append(0)
    return tuple(parts)  # type: ignore[return-value]


def _request(url: str, timeout: int = _TIMEOUT) -> urllib.request.Request:
    return urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": "application/json, text/plain, */*"},
    )


def _json(url: str, timeout: int = _TIMEOUT) -> dict:
    with urllib.request.urlopen(_request(url, timeout), timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _text(url: str, timeout: int = _TIMEOUT) -> str:
    with urllib.request.urlopen(_request(url, timeout), timeout=timeout) as resp:
        return resp.read().decode("utf-8", "replace")


def _url(value: str) -> str:
    url = urllib.parse.urljoin(_PROJECT_URL, str(value or ""))
    if urllib.parse.urlsplit(url).scheme != "https":
        raise UpdateError("The release asset URL is not HTTPS.")
    return url


def _asset(links: list, label: str, suffix: str) -> str:
    for link in links:
        if not isinstance(link, dict):
            continue
        name = str(link.get("name") or "")
        url = str(link.get("url") or "")
        path = urllib.parse.urlsplit(url).path.lower()
        if label.lower() in name.lower() or path.endswith(suffix.lower()):
            return _url(url)
    return ""


def _release_payload(release: dict) -> dict:
    tag = str(release.get("tag_name") or "").strip()
    if not tag:
        raise UpdateError("The latest release has no tag.")
    links = list((release.get("assets") or {}).get("links") or [])
    image_url = _asset(links, "Aria AppImage", ".appimage")
    sha_url = _asset(links, "SHA-256", ".sha256")
    if not image_url or not sha_url:
        raise UpdateError("The latest release is missing the AppImage or SHA-256 asset.")
    version = tag[1:] if tag[:1].lower() == "v" else tag
    return {
        "tag": tag,
        "version": version,
        "notes": str(release.get("description") or ""),
        "imageUrl": image_url,
        "shaUrl": sha_url,
        "releaseUrl": f"{_PROJECT_URL}/-/releases/{urllib.parse.quote(tag, safe='')}",
        "releasedAt": str(release.get("released_at") or ""),
    }


def fetch_latest_release() -> dict:
    return _release_payload(_json(_LATEST_URL))


def appimage_path() -> Path | None:
    raw = os.environ.get("APPIMAGE", "").strip()
    if not raw:
        return None
    path = Path(raw).expanduser()
    try:
        path = path.resolve()
    except OSError:
        path = path.absolute()
    return path if path.is_file() else None


def _content_length(url: str) -> int:
    try:
        req = urllib.request.Request(
            url, headers={"User-Agent": USER_AGENT}, method="HEAD"
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            return int(resp.headers.get("Content-Length") or 0)
    except Exception:
        return 0


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(_CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _expected_sha(url: str) -> str:
    match = re.search(r"\b([0-9a-fA-F]{64})\b", _text(url, 30))
    if not match:
        raise UpdateError("The release checksum file is not valid.")
    return match.group(1).lower()


def _download_destination(target: Path | None) -> tuple[Path, bool]:
    if target is not None and os.access(target.parent, os.W_OK):
        return target, True
    downloads = Path.home() / "Downloads"
    if downloads.is_dir() and os.access(downloads, os.W_OK):
        return downloads, False
    fallback = STATE_DIR / "updates"
    fallback.mkdir(parents=True, exist_ok=True)
    return fallback, False


def check_for_update(current: str | None = None) -> dict:
    current = current or __version__
    release = fetch_latest_release()
    available = _version_key(release["version"]) > _version_key(current)
    target = appimage_path()
    can_install = bool(target is not None and os.access(target.parent, os.W_OK))
    reason = ""
    if not target:
        reason = "Automatic install is only available for the AppImage build."
    elif not can_install:
        reason = "The folder containing the AppImage is not writable."
    size = _content_length(release["imageUrl"]) if available else 0
    return {
        "ok": True,
        "current": current,
        "latest": release["version"],
        "tag": release["tag"],
        "updateAvailable": available,
        "canInstall": can_install,
        "installReason": reason,
        "appimagePath": str(target) if target else "",
        "size": size,
        "notes": release["notes"],
        "releaseUrl": release["releaseUrl"],
        "releasedAt": release["releasedAt"],
    }


def install_update(
    current: str | None = None,
    cancel_event=None,
    progress=None,
) -> dict:
    current = current or __version__
    release = fetch_latest_release()
    if _version_key(release["version"]) <= _version_key(current):
        raise UpdateError("Aria is already up to date.")

    target = appimage_path()
    destination, replace_running = _download_destination(target)
    version = release["version"]
    filename = f"Aria-{version}-x86_64.AppImage"
    if destination == target:
        final_path = destination
    else:
        final_path = destination / filename
    partial = final_path.with_name(final_path.name + ".part")
    expected = _expected_sha(release["shaUrl"])
    total = _content_length(release["imageUrl"])

    if total:
        free = shutil.disk_usage(destination).free
        if free < total + 64 * 1024 * 1024:
            raise UpdateError("Not enough free disk space for the update.")

    try:
        downloaded = 0
        with urllib.request.urlopen(
            _request(release["imageUrl"], 60), timeout=60
        ) as resp, partial.open("wb") as handle:
            header_total = int(resp.headers.get("Content-Length") or 0)
            if header_total:
                total = header_total
            while True:
                if cancel_event is not None and cancel_event.is_set():
                    raise UpdateCancelled()
                chunk = resp.read(_CHUNK)
                if not chunk:
                    break
                handle.write(chunk)
                downloaded += len(chunk)
                if progress is not None:
                    progress(downloaded, total)
            handle.flush()
            os.fsync(handle.fileno())

        if cancel_event is not None and cancel_event.is_set():
            raise UpdateCancelled()
        if _sha256(partial) != expected:
            raise UpdateError("Downloaded update failed SHA-256 verification.")
        with partial.open("rb") as handle:
            if handle.read(4) != b"\x7fELF":
                raise UpdateError("Downloaded update is not an executable AppImage.")

        mode = stat.S_IMODE(target.stat().st_mode) if replace_running and target else 0o755
        os.chmod(partial, mode | 0o111)
        os.replace(partial, final_path)
        return {
            "ok": True,
            "installed": bool(replace_running),
            "path": str(final_path),
            "version": version,
            "notes": release["notes"],
            "releaseUrl": release["releaseUrl"],
            "size": downloaded,
        }
    except Exception:
        try:
            partial.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    finally:
        if cancel_event is not None and cancel_event.is_set():
            try:
                partial.unlink(missing_ok=True)
            except OSError:
                pass


def fetch_release_notes(version: str | None = None) -> dict:
    value = str(version or __version__).strip()
    tag = value if value[:1].lower() == "v" else f"v{value}"
    data = _json(_RELEASE_URL.format(tag=urllib.parse.quote(tag, safe="")))
    return {
        "ok": True,
        "version": value,
        "tag": tag,
        "notes": str(data.get("description") or ""),
        "releaseUrl": f"{_PROJECT_URL}/-/releases/{urllib.parse.quote(tag, safe='')}",
    }


def launch_after_exit(path: str | Path | None = None, parent_pid: int | None = None) -> None:
    appimage = Path(path) if path else appimage_path()
    if appimage is None or not appimage.is_file():
        raise UpdateError("The AppImage path is unavailable.")
    if not os.access(appimage, os.X_OK):
        raise UpdateError("The updated AppImage is not executable.")
    pid = int(parent_pid or os.getpid())
    env = os.environ.copy()
    for key in (
        "LD_LIBRARY_PATH", "LD_PRELOAD", "PYTHONHOME", "PYTHONPATH",
        "QT_PLUGIN_PATH", "QT_QPA_PLATFORM_PLUGIN_PATH", "ARIA_LIB_PATH",
        "ARIA_QT_RUNTIME", "ARIA_GL_MODE", "ARIA_SOFTWARE_FLAGS",
        "APPDIR", "APPIMAGE", "ARGV0",
    ):
        env.pop(key, None)
    script = 'i=0; while kill -0 "$1" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.2; i=$((i+1)); done; exec "$2"'
    subprocess.Popen(
        ["/bin/sh", "-c", script, "aria-restart", str(pid), str(appimage)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        close_fds=True,
        env=env,
    )
