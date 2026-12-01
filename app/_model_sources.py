"""Frozen model sources for Aria's Auto-Time models.

Aria prefers copies of each upstream HuggingFace model repo mirrored under
``DEFAULT_HF_MIRROR`` (same repo name), falling back to upstream when a
mirror is missing. Non-HF assets (BS-RoFormer) come from
``DEFAULT_MODEL_SOURCES``.

Downloads/extractions cache under ~/.cache/Aria/models/<model key>/ so
they survive app updates.
"""

from __future__ import annotations

import os
import shutil
import urllib.request
import zipfile
from pathlib import Path

from app.paths import CACHE_DIR
from app import USER_AGENT
_CACHE_BASE = CACHE_DIR / "models"

# Frozen copies (Option A): each upstream HF model repo is mirrored under this
# owner with the same name. There is no user-facing setting: the app always
# prefers the mirror and falls back upstream.
DEFAULT_HF_MIRROR = "MisterCD"

# Single-file assets that are not an HF model repo (BS-RoFormer ckpt).
_ASSET_BASE = "https://huggingface.co/MisterCD/aria-at-models/resolve/main"
DEFAULT_MODEL_SOURCES = {
    "roformer_best": f"{_ASSET_BASE}/model_bs_roformer_ep_317_sdr_12.9755.ckpt",
}


def hf_mirror() -> str:
    """Frozen mirror owner used for every HF model repo."""
    return DEFAULT_HF_MIRROR


def mirror_repo(repo: str, mirror: str = "") -> str:
    """Rewrite a HF repo to the frozen mirror owner."""
    mirror = mirror or hf_mirror()
    if not mirror or "/" not in repo:
        return repo
    return f"{mirror}/{repo.split('/', 1)[1]}"


def get_source(model_key: str) -> str:
    """Frozen default asset source for a model ('' if none)."""
    return DEFAULT_MODEL_SOURCES.get(model_key, "")


def _models_dir(model_key: str) -> Path:
    return _CACHE_BASE / model_key


def _dir_has_files(p: Path) -> bool:
    try:
        return p.is_dir() and any(p.iterdir())
    except OSError:
        return False


def _fetch(url: str, dest: Path, progress_cb=None) -> None:
    req = urllib.request.Request(
        url, headers={"User-Agent": USER_AGENT, "Connection": "close"}
    )
    with urllib.request.urlopen(req, timeout=30) as resp, open(dest, "wb") as out:
        total = resp.headers.get("Content-Length")
        total = int(total) if total and total.isdigit() else 0
        done = 0
        while True:
            chunk = resp.read(1 << 20)
            if not chunk:
                break
            out.write(chunk)
            done += len(chunk)
            if progress_cb and total:
                try:
                    progress_cb(done, total)
                except Exception:
                    pass


def _extract_zip(zip_path: Path, dest_dir: Path) -> None:
    dest_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path) as z:
        z.extractall(dest_dir)


def _materialize(model_key: str, source: str, progress_cb=None):
    """Turn a source value into ("kind", "value").

    kind is one of: "hf" (repo id), "dir" (local folder), "file" (local
    file), "error" (detail string).
    """
    s = source.strip()
    if not s:
        return ("error", "empty source")

    # Absolute local path
    if os.path.isabs(s):
        p = Path(s)
        if p.is_dir():
            return ("dir", str(p))
        if p.is_file():
            if p.suffix.lower() == ".zip":
                dest = _models_dir(model_key)
                if not _dir_has_files(dest):
                    _extract_zip(p, dest)
                return ("dir", str(dest))
            return ("file", str(p))
        return ("error", f"local path not found: {s}")

    # http(s) URL
    if s.startswith(("http://", "https://")):
        dest_dir = _models_dir(model_key)
        dest_dir.mkdir(parents=True, exist_ok=True)
        path = s.split("?")[0]
        if path.lower().endswith(".zip"):
            if not _dir_has_files(dest_dir):
                tmp = dest_dir / "download.zip"
                _fetch(s, tmp, progress_cb=progress_cb)
                try:
                    _extract_zip(tmp, dest_dir)
                finally:
                    tmp.unlink(missing_ok=True)
            return ("dir", str(dest_dir))
        filename = path.rsplit("/", 1)[-1] or "model.bin"
        file_path = dest_dir / filename
        if not file_path.is_file():
            _fetch(s, file_path, progress_cb=progress_cb)
        return ("file", str(file_path))

    # HF repo id
    if "/" in s:
        return ("hf", s)

    return ("error", f"unrecognized source: {s}")


def resolve_model_source(model_key: str, default_repo: str = "",
                         progress_cb=None) -> dict:
    """Resolve the loader input for a model.

    Returns {"kind": "hf"|"dir"|"file"|"error", "value": str}. Non-HF assets
    (RoFormer) are downloaded/extracted to the model cache first.
    """
    source = DEFAULT_MODEL_SOURCES.get(model_key, "")
    if source:
        try:
            kind, value = _materialize(model_key, source, progress_cb=progress_cb)
            if kind != "error":
                return {"kind": kind, "value": value}
        except Exception:
            pass

    if default_repo:
        return {"kind": "hf", "value": default_repo}
    return {"kind": "error", "value": ""}


def override_status(model_key: str) -> str:
    """'none' | 'cached' | 'pending' for a frozen asset (never downloads)."""
    source = get_source(model_key)
    if not source:
        return "none"
    s = source.strip()
    if os.path.isabs(s):
        p = Path(s)
        return "cached" if (p.is_dir() or p.is_file()) else "pending"
    if s.startswith(("http://", "https://")):
        return "cached" if _dir_has_files(_models_dir(model_key)) else "pending"
    return "cached"  # HF repo id - HF handles its own cache


def override_cached(model_key: str) -> bool:
    """True when a frozen asset has been materialized locally."""
    return override_status(model_key) == "cached"


def delete_override_cache(model_key: str) -> None:
    """Remove a downloaded/extracted frozen asset from the cache dir."""
    d = _models_dir(model_key)
    if d.exists():
        shutil.rmtree(d, ignore_errors=True)
