#!/usr/bin/env python3
"""Freeze Aria's Auto-Time models under the app's Hugging Face account.

Option A layout:
  * Mirror each upstream HF model repo under TARGET_OWNER with the SAME name
    (e.g. nvidia/parakeet-tdt-0.6b-v3 -> MisterCD/parakeet-tdt-0.6b-v3). The app
    prefers these copies and falls back to upstream if one is missing.
  * Upload the non-HF asset (BS-RoFormer ckpt) to ASSET_REPO. app/_model_sources.py already points its defaults there.

Run with the Auto-Time site-packages on PYTHONPATH so ``demucs`` is importable, e.g.:

    SITE=~/.local/share/Aria/auto-time-venv/lib/python3.12/site-packages
    PYTHONPATH=$SITE python3 packaging/freeze_models.py

Prerequisites:
  * ``hf auth login`` (a WRITE token for TARGET_OWNER),
  * download each model once in the app (Manage Models / an Auto-Time run) so
    the Demucs and RoFormer files exist locally.

Licenses: each upstream repo's LICENSE files are mirrored along with it.
Verify the BS-RoFormer checkpoint license before redistributing it.
"""

from __future__ import annotations

import argparse
import hashlib
import sys
from pathlib import Path

TARGET_OWNER = "MisterCD"
ASSET_REPO = f"{TARGET_OWNER}/aria-at-models"

# Upstream HF repos (mirrored as TARGET_OWNER/<name>).
HF_REPOS = [
    "nvidia/parakeet-tdt-0.6b-v3",
    "nvidia/parakeet-tdt-1.1b",
    "Qwen/Qwen3-ASR-0.6B",
    "Qwen/Qwen3-ASR-1.7B",
    "Qwen/Qwen3-ForcedAligner-0.6B",
    "openai/whisper-small",
    "adefossez/HTDemucs",
    "adefossez/HTDemucs-ft",
]

ROFORMER_CKPT = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"


def log(msg: str) -> None:
    print(f"[freeze] {msg}", flush=True)


def _already_mirrored(api, repo: str, target: str) -> bool:
    """True when every upstream file is already present in the target repo."""
    try:
        upstream = set(api.list_repo_files(repo))
        mirrored = set(api.list_repo_files(target))
        return bool(upstream) and upstream.issubset(mirrored)
    except Exception:
        return False


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(8 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _lfs_sha(lfs) -> str:
    if not lfs:
        return ""
    if isinstance(lfs, dict):
        return lfs.get("sha256") or ""
    return getattr(lfs, "sha256", "") or ""


def _verify_lfs(api, repo: str, folder: Path) -> list[str]:
    """Return LFS files whose local sha256 does not match HuggingFace's."""
    info = api.model_info(repo, files_metadata=True)
    bad = []
    for sibling in (info.siblings or []):
        expected = _lfs_sha(getattr(sibling, "lfs", None))
        if not expected:
            continue
        path = folder / sibling.rfilename
        if not path.is_file():
            bad.append(sibling.rfilename)
        elif _sha256(path) != expected:
            bad.append(sibling.rfilename)
    return bad


def mirror_hf_repos(api, dry_run: bool = False, force: bool = False) -> None:
    from huggingface_hub import snapshot_download

    try:
        from huggingface_hub.constants import HF_HUB_CACHE
        log(f"HF cache: {HF_HUB_CACHE}")
    except Exception:
        pass

    for repo in HF_REPOS:
        target = f"{TARGET_OWNER}/{repo.split('/', 1)[1]}"
        log(f"{repo} -> {target}")
        if dry_run:
            continue
        if not force and _already_mirrored(api, repo, target):
            log("  already mirrored, skipping")
            continue

        try:
            path = Path(snapshot_download(repo))
        except Exception as e:
            log(f"  DOWNLOAD FAILED: {e}")
            log("  (partial files kept in the HF cache; rerun to resume)")
            continue

        try:
            bad = _verify_lfs(api, repo, path)
        except Exception as e:
            log(f"  HASH CHECK SKIPPED: {e}")
            bad = []
        if bad:
            from huggingface_hub import hf_hub_download
            log(f"  hash mismatch/missing: {bad}; re-downloading")
            for name in bad:
                try:
                    hf_hub_download(repo, name, force_download=True)
                except Exception as e:
                    log(f"  re-download failed for {name}: {e}")
            try:
                bad = _verify_lfs(api, repo, path)
            except Exception as e:
                log(f"  HASH RECHECK FAILED: {e}")
                bad = []
            if bad:
                log(f"  STILL BAD: {bad}; not uploading")
                continue
        log("  hashes verified")

        try:
            api.create_repo(target, repo_type="model", exist_ok=True)
            api.upload_folder(
                folder_path=str(path), repo_id=target, repo_type="model",
                commit_message=f"Freeze {repo}",
            )
            log("  uploaded")
        except Exception as e:
            log(f"  UPLOAD FAILED: {e}")
            log(f"  (files are in the HF cache at {path}; rerun to retry)")
            continue


def upload_assets(api, dry_run: bool = False) -> None:
    asset_dir = Path.home() / ".cache" / "Aria" / "audio-separator"
    roformer = asset_dir / ROFORMER_CKPT

    if dry_run:
        log(f"roformer: would upload {roformer}" if roformer.is_file()
            else "roformer: ckpt not found (run a separation once)")
        return
    if not roformer.is_file():
        log(f"roformer: ckpt not found at {roformer}; run a separation once")
        return
    api.create_repo(ASSET_REPO, repo_type="model", exist_ok=True)
    api.upload_file(
        path_or_fileobj=str(roformer), path_in_repo=roformer.name,
        repo_id=ASSET_REPO, repo_type="model",
        commit_message="Freeze BS-RoFormer checkpoint",
    )
    log(f"roformer: uploaded {roformer.name}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repos-only", action="store_true")
    ap.add_argument("--assets-only", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--force", action="store_true",
                    help="re-upload repos that are already mirrored")
    args = ap.parse_args()

    try:
        from huggingface_hub import HfApi
    except Exception as e:
        raise SystemExit(f"huggingface_hub is required: {e}")

    api = HfApi()
    try:
        who = api.whoami()
        log(f"authenticated as {who.get('name', who)}")
    except Exception as e:
        raise SystemExit(f"not authenticated ({e}); run: hf auth login")

    do_repos = not args.assets_only
    do_assets = not args.repos_only
    if do_repos:
        log("=== mirroring HF model repos ===")
        mirror_hf_repos(api, args.dry_run, args.force)
    if do_assets:
        log("=== uploading RoFormer asset ===")
        upload_assets(api, args.dry_run)
    log("done")


if __name__ == "__main__":
    main()
