"""Prebuilt Auto-Time runtime: download + unpack.

Auto-Time's Auto-Time stack (torch + NeMo + demucs + ...) is heavy, and resolving it
with pip used to break every time PyTorch changed which wheels/indexes exist
(e.g. `torch==2.6.0` is absent from most ROCm indexes -> "No matching
distribution found"). Instead of resolving at install time we ship FROZEN
site-packages trees — one per GPU class — built by scripts/build_auto_time_venvs.sh and
hosted on Hugging Face, and just download the matching one.

Artifacts (public repo, see HF_REPO):
    cpu      — no usable GPU
    cuda12   — NVIDIA sm_50..sm_90  (GTX 10-series .. RTX 40-series), cu126
    cuda128  — NVIDIA sm_75..sm_120 (RTX 20-series .. RTX 50-series), cu128
    rocm     — AMD, self-contained ROCm (rocm7.0; bundles the ROCm runtime, so
               the user's system ROCm is never needed or consulted)

The pip path in web_bridge._InstallWorker stays as a fallback for when HF is
unreachable or the artifact fails verification.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import urllib.error
import urllib.request
from pathlib import Path

from app._binaries import auto_time_site_packages, auto_time_venv_dir
from app import __version__

# Public model repo that hosts the frozen runtimes + manifest.json.
HF_REPO = os.environ.get("ARIA_AT_REPO", "MisterCD/aria-at-runtime")
# "main" always points at the newest upload; set ARIA_AT_REVISION to a commit
# hash to pin exactly (the manifest also carries per-file sha256).
HF_REVISION = os.environ.get("ARIA_AT_REVISION", "main")
_HF_BASE = f"https://huggingface.co/{HF_REPO}/resolve/{HF_REVISION}"
MANIFEST_URL = f"{_HF_BASE}/manifest.json"

# Written after a successful install + self-test.
MARKER_NAME = ".aria-at-installed.json"

_USER_AGENT = f"Aria-AutoTime/{__version__}"
_CHUNK = 1 << 20  # 1 MiB

# Actual compressed artifact sizes in bytes (mirrored from manifest.json r1).
# Used to show an accurate first-run download size WITHOUT a network call.
# Update these whenever a new runtime version is uploaded; build_auto_time_venvs.py
# prints the sizes it produced.
RUNTIME_SIZES = {
    "cpu": 656_782_019,
    "cuda12": 3_440_449_804,
    "cuda128": 3_932_971_826,
    "rocm": 5_317_728_576,
    "xpu": 0,  # filled in after building the Intel artifact
}


class RuntimeInstallError(Exception):
    """The prebuilt runtime could not be fetched/verified/unpacked."""


def _human(n: int) -> str:
    f = float(n)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if f < 1024 or unit == "TB":
            return f"{int(f)} {unit}" if unit == "B" else f"{f:.1f} {unit}"
        f /= 1024
    return f"{f:.1f} TB"


def human_size(n: int | None) -> str:
    """Human-readable DECIMAL size ("656.8 MB"), matching HF's display."""
    if not n:
        return ""
    f = float(n)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if f < 1000 or unit == "TB":
            return f"{int(f)} {unit}" if unit == "B" else f"{f:.1f} {unit}"
        f /= 1000
    return f"{f:.1f} TB"


def fetch_manifest(timeout: int = 25) -> dict:
    """Fetch and sanity-check manifest.json from the HF repo."""
    req = urllib.request.Request(MANIFEST_URL, headers={"User-Agent": _USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raise RuntimeInstallError(f"manifest HTTP {e.code} ({MANIFEST_URL})") from e
    except urllib.error.URLError as e:
        raise RuntimeInstallError(f"manifest unreachable: {e.reason}") from e
    except Exception as e:
        raise RuntimeInstallError(f"manifest fetch failed: {e}") from e
    if not isinstance(data, dict) or not isinstance(data.get("variants"), dict):
        raise RuntimeInstallError("manifest is malformed")
    return data


def _variant_entry(manifest: dict, variant: str) -> dict:
    entry = manifest.get("variants", {}).get(variant)
    if not isinstance(entry, dict) or not entry.get("file"):
        raise RuntimeInstallError(f"runtime variant {variant!r} not in manifest")
    return entry


def _check_abi(manifest: dict) -> None:
    want = f"cp{sys.version_info.major}{sys.version_info.minor}"
    got = manifest.get("python_abi")
    if got and got != want:
        raise RuntimeInstallError(
            f"runtime built for {got}, this app runs {want} — update Aria")


def _free_space_ok(path: Path, needed: int) -> bool:
    try:
        return shutil.disk_usage(str(path)).free >= needed
    except Exception:
        return True


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(_CHUNK), b""):
            h.update(chunk)
    return h.hexdigest()


def download(url: str, dest: Path, *, sha256: str | None = None,
             size: int | None = None, progress_cb=None, cancel_check=None,
             timeout: int = 60) -> None:
    """Resumable download to `dest`, then verify sha256 if given.

    progress_cb(done_bytes, total_bytes). Cancellation via cancel_check().
    """
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    have = dest.stat().st_size if dest.exists() else 0

    headers = {"User-Agent": _USER_AGENT}
    if have:
        headers["Range"] = f"bytes={have}-"

    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            status = getattr(r, "status", 200)
            if have and status != 206:
                # Server ignored the Range and is resending the whole file.
                have = 0
            total = size
            cl = r.headers.get("Content-Length")
            if cl and cl.isdigit():
                total = have + int(cl)
            with open(dest, "ab" if have else "wb") as f:
                done = have
                while True:
                    if cancel_check and cancel_check():
                        raise RuntimeInstallError("cancelled")
                    chunk = r.read(_CHUNK)
                    if not chunk:
                        break
                    f.write(chunk)
                    done += len(chunk)
                    if progress_cb and total:
                        progress_cb(done, total)
    except RuntimeInstallError:
        raise
    except urllib.error.HTTPError as e:
        raise RuntimeInstallError(f"download failed: HTTP {e.code}") from e
    except urllib.error.URLError as e:
        raise RuntimeInstallError(f"download failed: {e.reason}") from e
    except Exception as e:
        raise RuntimeInstallError(f"download failed: {e}") from e

    if sha256:
        actual = _sha256_file(dest)
        if actual != sha256:
            try:
                dest.unlink()
            except OSError:
                pass
            raise RuntimeInstallError(
                f"checksum mismatch (got {actual[:12]}…, expected {sha256[:12]}…)")


def extract(archive: Path, dest: Path, *, cancel_check=None) -> None:
    """Extract a .tar.zst whose members sit at the archive root into `dest`.

    Uses the bundled `zstandard` module (added to the AppImage core python);
    falls back to a system zstd/tar if that import is unavailable (dev mode).
    """
    dest.mkdir(parents=True, exist_ok=True)
    try:
        import zstandard  # noqa: F401  (bundled in the AppImage core python)
    except Exception:
        zstandard = None

    if zstandard is not None:
        with open(archive, "rb") as fh:
            dctx = zstandard.ZstdDecompressor()
            with dctx.stream_reader(fh) as reader:
                with tarfile.open(fileobj=reader, mode="r|") as tar:
                    for member in tar:
                        if cancel_check and cancel_check():
                            raise RuntimeInstallError("cancelled")
                        try:
                            tar.extract(member, path=str(dest), filter="data")
                        except TypeError:
                            # Python < 3.12 without the filter kwarg.
                            tar.extract(member, path=str(dest))
        return

    for cmd in (
        ["tar", "--zstd", "-xf", str(archive), "-C", str(dest)],
        ["tar", "--use-compress-program=unzstd", "-xf", str(archive), "-C", str(dest)],
    ):
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=7200)
            if r.returncode == 0:
                return
        except Exception:
            continue
    raise RuntimeInstallError(
        "cannot unpack .tar.zst (no bundled zstandard and no system tar/zstd)")


def install_runtime(variant: str, *, progress_cb=None, status_cb=None,
                    debug_cb=None, cancel_check=None) -> dict:
    """Download, verify and unpack the runtime artifact for `variant`.

    Downloads to auto-time-venv/.download, unpacks to a staging dir, then atomically
    swaps it into place at auto-time-venv/lib/pythonX.Y/site-packages.
    Returns {"variant", "file", "torch_version"}.
    """
    def _status(msg):
        if status_cb:
            status_cb(msg)

    def _dbg(msg):
        if debug_cb:
            debug_cb(msg)

    manifest = fetch_manifest()
    _check_abi(manifest)
    entry = _variant_entry(manifest, variant)
    fname = entry["file"]
    sha = entry.get("sha256")
    size = int(entry.get("size") or 0)
    url = f"{_HF_BASE}/{fname}"
    _dbg(f"[AT] manifest ok: variant={variant} file={fname} size={size}")

    venv = auto_time_venv_dir()
    venv.mkdir(parents=True, exist_ok=True)
    # Download + unpacked copy both live on disk at once; budget ~2x + headroom.
    if not _free_space_ok(venv, (size * 2) + (2 << 30)):
        raise RuntimeInstallError(
            f"not enough free disk space for the Auto-Time runtime "
            f"(need ~{_human(size * 2 + (2 << 30))})")

    dl_dir = venv / ".download"
    dl_dir.mkdir(parents=True, exist_ok=True)
    archive = dl_dir / fname

    _status(f"Downloading Auto-Time runtime ({_human(size)})…")
    download(url, archive, sha256=sha, size=size,
             progress_cb=progress_cb, cancel_check=cancel_check)

    target = auto_time_site_packages()
    target.parent.mkdir(parents=True, exist_ok=True)
    staging = venv / "site-packages.staging"
    if staging.exists():
        shutil.rmtree(staging, ignore_errors=True)

    _status("Unpacking Auto-Time runtime…")
    try:
        extract(archive, staging, cancel_check=cancel_check)
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise

    # Atomic-ish swap: move the live tree aside, drop the new one in, clean up.
    old = venv / "site-packages.old"
    if old.exists():
        shutil.rmtree(old, ignore_errors=True)
    if target.exists():
        target.rename(old)
    try:
        staging.rename(target)
    except Exception:
        if old.exists() and not target.exists():
            old.rename(target)
        raise
    if old.exists():
        shutil.rmtree(old, ignore_errors=True)

    try:
        archive.unlink()
        dl_dir.rmdir()
    except OSError:
        pass

    try:
        (venv / MARKER_NAME).write_text(json.dumps({
            "variant": variant,
            "file": fname,
            "torch_version": entry.get("torch_version"),
            "python_abi": manifest.get("python_abi"),
        }))
    except OSError:
        pass

    _dbg(f"[AT] installed variant={variant}")
    return {"variant": variant, "file": fname,
            "torch_version": entry.get("torch_version")}


def installed_marker() -> dict | None:
    """The marker written by the last successful install, or None."""
    try:
        return json.loads((auto_time_venv_dir() / MARKER_NAME).read_text())
    except Exception:
        return None


def self_test() -> dict:
    """Import torch in the Auto-Time env and report what it can use.

    Returns {"imported": bool, "version", "cuda", "hip", "count", "name"} or
    {"imported": False, "error": str}. `cuda` is True for ROCm too (torch uses
    the CUDA API for HIP).
    """
    from app._binaries import auto_time_env, resolve_auto_time_python

    code = (
        "import json, torch;"
        "c = torch.cuda.is_available();"
        "x = bool(getattr(torch, 'xpu', None) and torch.xpu.is_available());"
        "h = getattr(torch.version, 'hip', None);"
        "n = torch.cuda.device_count() if c else (torch.xpu.device_count() if x else 0);"
        "name = (torch.cuda.get_device_name(0) if c and n else"
        " (torch.xpu.get_device_name(0) if x and n else 'Unknown GPU'));"
        "print(json.dumps({'version': torch.__version__, 'cuda': c, 'xpu': x,"
        " 'hip': h, 'count': n, 'name': name}))"
    )
    try:
        r = subprocess.run(
            [resolve_auto_time_python(), "-s", "-c", code],
            capture_output=True, text=True, timeout=120, env=auto_time_env(),
        )
    except Exception as e:
        return {"imported": False, "error": str(e)}
    for line in (r.stdout or "").strip().split("\n"):
        line = line.strip()
        if line.startswith("{"):
            try:
                info = json.loads(line)
            except Exception:
                continue
            info["imported"] = True
            # is_available() can be true while the GPU library is unusable
            # (e.g. a ROCm wheel missing kernels for this arch -> rocBLAS
            # aborts the process). Run a tiny matmul in its own subprocess so
            # an abort cannot lose the import result.
            info["compute"] = True
            if info.get("cuda") or info.get("xpu"):
                probe = (
                    "import torch\n"
                    "d = 'cuda' if torch.cuda.is_available() else "
                    "('xpu' if getattr(torch, 'xpu', None) and torch.xpu.is_available() else 'cpu')\n"
                    "a = torch.randn(64, 64, device=d)\n"
                    "b = a @ a\n"
                    "if d == 'cuda':\n"
                    "    torch.cuda.synchronize()\n"
                    "elif d == 'xpu':\n"
                    "    torch.xpu.synchronize()\n"
                    "print('COMPUTE_OK')\n"
                )
                try:
                    r2 = subprocess.run(
                        [resolve_auto_time_python(), "-s", "-c", probe],
                        capture_output=True, text=True, timeout=120, env=auto_time_env(),
                    )
                    info["compute"] = (r2.returncode == 0
                                       and "COMPUTE_OK" in (r2.stdout or ""))
                    if not info["compute"]:
                        info["compute_error"] = (
                            (r2.stderr or "") + (r2.stdout or "")
                        ).strip()[-400:]
                except Exception as e:
                    info["compute"] = False
                    info["compute_error"] = str(e)
            return info
    err = (r.stderr or "torch import produced no output").strip()
    return {"imported": False, "error": err[-400:]}
