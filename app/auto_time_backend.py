"""Auto-Time backend — Demucs/Roformer vocal separation + multi-backend ASR transcription."""

import json
import fnmatch
import os
import re
import shutil
import sys
import tempfile
import threading
import time
from pathlib import Path
import logging
from typing import Callable, Optional

import numpy as np
import soundfile as sf

from app.gpu_detect import detect_gpu
from app import auto_time_memory
from app._binaries import resolve_auto_time_python, worker_script as worker_script_path, clean_env, auto_time_env
from app._model_sources import (
    hf_mirror,
    mirror_repo,
    resolve_model_source,
    override_status,
    override_cached,
    delete_override_cache,
)

logger = logging.getLogger(__name__)


def _worker_log_path(name: str) -> str:
    """Persistent log for an Auto-Time worker subprocess (~/.local/share/Aria/<name>).

    The app is often launched from a terminal that can close when a native crash
    takes the process down; writing worker stderr to a stable file means the
    traceback (or the absence of one after SIGKILL) survives for diagnosis.
    """
    try:
        from app.paths import DATA_DIR
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        return str(DATA_DIR / name)
    except Exception:
        return str(Path(tempfile.gettempdir()) / name)


def _read_tail(path: str, limit: int = 4000) -> str:
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - limit))
            return f.read().decode("utf-8", "replace")
    except Exception:
        return ""


def _proc_rss_mb(pid: int) -> float | None:
    """Resident memory of a process in MB (Linux), or None if it's gone."""
    try:
        with open(f"/proc/{pid}/status", encoding="ascii") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) / 1024.0
    except Exception:
        return None
    return None


class _MemoryWatchdog(threading.Thread):
    """Stop a worker before its RAM use triggers the system OOM killer.

    Polls the worker's RSS; when it crosses cap_mb, kills the process group
    (SIGTERM, then SIGKILL after a grace period). `hit` stays True so the
    caller can report a clear memory-limit error instead of "cancelled".
    This is why only the worker dies — the app and desktop stay alive.
    """

    def __init__(self, pid: int, cap_mb: int):
        super().__init__(daemon=True)
        self._pid = pid
        self.cap_mb = cap_mb
        self._stop_evt = threading.Event()
        self.hit = False
        self.peak_mb = 0.0

    def run(self):
        import signal
        while not self._stop_evt.is_set():
            rss = _proc_rss_mb(self._pid)
            if rss is None:
                return
            if rss > self.peak_mb:
                self.peak_mb = rss
            if rss > self.cap_mb:
                self.hit = True
                try:
                    os.killpg(os.getpgid(self._pid), signal.SIGTERM)
                except Exception:
                    pass
                for _ in range(20):
                    if self._stop_evt.wait(0.1):
                        return
                    if _proc_rss_mb(self._pid) is None:
                        return
                try:
                    os.killpg(os.getpgid(self._pid), signal.SIGKILL)
                except Exception:
                    pass
                return
            self._stop_evt.wait(0.5)

    def stop(self):
        self._stop_evt.set()


def _auto_time_worker_env(threads=None, chunk_s=None) -> dict:
    """Worker environment with the CPU thread cap and chunk size for this run."""
    env = auto_time_env()
    if threads is None:
        threads = auto_time_memory.cpu_threads_setting()
    env["ARIA_AUTO_TIME_THREADS"] = str(threads)
    env["ARIA_AUTO_TIME_CHUNK_S"] = str(int(chunk_s or 0))
    return env

# ── Demucs models ──

DEFAULT_DEMUCS_MODEL = "htdemucs_ft"

DEMUCS_MODELS = {
    "htdemucs": {
        "label": "htdemucs (fast)",
        "size": "~84MB",
    },
    "htdemucs_ft": {
        "label": "htdemucs_ft (best quality)",
        "size": "~336MB",
    },
}

# Checkpoint filenames for the demucs bags we ship. Hardcoded so the app
# process (which has no demucs) can check/delete the cache. Signatures are
# stable for the bundled demucs release.
_DEMUCS_FILES = {
    "htdemucs": ["955717e8-8726e21a.th"],
    "htdemucs_ft": [
        "f7e0c4bc-ba3fe64a.th", "d12395a8-e57c48e6.th",
        "92cfc3b6-ef3bcb9c.th", "04573f0d-f3cf25b2.th",
    ],
}

# Newer Demucs loads bags from the HuggingFace hub (demucs/hf.py), which
# caches under ~/.cache/huggingface/hub. Keep both locations in sync.
_DEMUCS_HF = {
    "htdemucs": ("adefossez/HTDemucs", ["955717e8.safetensors"]),
    "htdemucs_ft": ("adefossez/HTDemucs-ft", [
        "f7e0c4bc.safetensors", "d12395a8.safetensors",
        "92cfc3b6.safetensors", "04573f0d.safetensors",
    ]),
}

# ── Roformer models ──

ROFORMER_MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"

# Persistent storage for the BS-RoFormer checkpoint. Must NOT be /tmp — that
# is ephemeral, so a downloaded model silently vanishes on reboot and gets
# re-downloaded (~640MB) on every separation. Kept alongside the HF cache.
from app.paths import AUDIO_SEPARATOR_MODEL_DIR as SEPARATOR_MODEL_DIR, CONFIG_FILE as _CONFIG_FILE

ROFORMER_MODELS = {
    "roformer_best": {
        "label": "BS-RoFormer (best quality)",
        "checkpoint": ROFORMER_MODEL,
        "size": "~640MB",
    },
}

# ── ASR model definitions (flat list for UI) ──

_QWEN_LANGUAGES = [
    "auto", "en", "zh", "yue", "ar", "de", "fr", "es", "pt", "id", "it",
    "ko", "ru", "th", "vi", "ja", "tr", "hi", "ms", "nl", "sv", "da",
    "fi", "pl", "cs", "fil", "fa", "el", "ro", "hu", "mk",
]

# Full Whisper language set (ISO 639-1 codes, "auto" first). Drives the
# language dropdown when Whisper Small is the active ASR model.
_WHISPER_LANGUAGES = [
    "auto", "af", "am", "ar", "as", "az", "ba", "be", "bg", "bn", "bo", "br",
    "bs", "ca", "cs", "cy", "da", "de", "el", "en", "es", "et", "eu", "fa",
    "fi", "fo", "fr", "gl", "gu", "ha", "haw", "he", "hi", "hr", "ht", "hu",
    "hy", "id", "is", "it", "ja", "jw", "ka", "kk", "km", "kn", "ko", "la",
    "lb", "ln", "lo", "lt", "lv", "mg", "mi", "mk", "ml", "mn", "mr", "ms",
    "mt", "my", "ne", "nl", "nn", "no", "oc", "pa", "pl", "ps", "pt", "ro",
    "ru", "sa", "sd", "si", "sk", "sl", "sn", "so", "sq", "sr", "su", "sv",
    "sw", "ta", "te", "tg", "th", "tk", "tl", "tr", "tt", "uk", "ur", "uz",
    "vi", "yi", "yo", "zh",
]

ASR_MODELS = {
    "parakeet_0.6B": {
        "engine": "parakeet",
        "label": "Parakeet 0.6B (25 Languages)",
        "repo": "nvidia/parakeet-tdt-0.6b-v3",
        "size": "~5.7GB",
        "languages": ["auto"],
    },
    "parakeet_1.1B": {
        "engine": "parakeet",
        "label": "Parakeet 1.1B (English Best)",
        "repo": "nvidia/parakeet-tdt-1.1b",
        "size": "~4.3GB",
        "languages": ["en"],
    },
    "qwen3_0.6B": {
        "engine": "qwen3",
        "label": "Qwen3 0.6B (Multilingual)",
        "repo": "Qwen/Qwen3-ASR-0.6B",
        "aligner_repo": "Qwen/Qwen3-ForcedAligner-0.6B",
        "size": "~3.7GB",
        "languages": list(_QWEN_LANGUAGES),
    },
    "qwen3_1.7B": {
        "engine": "qwen3",
        "label": "Qwen3 1.7B (Multilingual Best)",
        "repo": "Qwen/Qwen3-ASR-1.7B",
        "aligner_repo": "Qwen/Qwen3-ForcedAligner-0.6B",
        "size": "~6.5GB",
        "languages": list(_QWEN_LANGUAGES),
    },
    "whisper_small": {
        "engine": "whisper",
        "label": "Whisper Small (Recommended CPU)",
        "repo": "openai/whisper-small",
        "size": "~1.9GB",
        "languages": list(_WHISPER_LANGUAGES),
    },
}

# Files the loader actually needs, with a size floor (a little below the
# real file size). "sum" is for sharded models; "any" accepts one of several
# equivalent formats. This catches truncated caches, which a bare
# "some weight file exists" check would miss.
ASR_WEIGHTS = {
    "parakeet_0.6B": {"patterns": ("*.nemo",),
                      "min_bytes": 2_400_000_000, "mode": "any"},
    "parakeet_1.1B": {"patterns": ("*.nemo",),
                      "min_bytes": 4_100_000_000, "mode": "any"},
    "qwen3_0.6B": {"patterns": ("model*.safetensors",),
                   "min_bytes": 1_800_000_000, "mode": "sum"},
    "qwen3_1.7B": {"patterns": ("model*.safetensors",),
                   "min_bytes": 4_500_000_000, "mode": "sum"},
    "whisper_small": {"patterns": ("model.safetensors", "pytorch_model.bin"),
                      "min_bytes": 900_000_000, "mode": "any"},
}

DEFAULT_ASR_MODEL = "parakeet_0.6B"

# Approximate total GPU VRAM each model needs to run comfortably
# (bf16/fp16 weights + activations + CUDA context overhead). Used by
# web_bridge to fail fast with a human message instead of a raw CUDA
# out-of-memory traceback several minutes into transcription.
ASR_VRAM_FLOORS_MB = {
    "parakeet_0.6B": 2500,
    "parakeet_1.1B": 5200,
    "qwen3_0.6B": 4000,
    "qwen3_1.7B": 8000,
    "whisper_small": 2000,
}


def check_vram_for_model(model_key):
    """Return (ok, need_mb, have_mb) for running model_key on this GPU.

    ok=True whenever there is no meaningful VRAM report (no GPU, unknown
    size) - CPU-only hosts never take the GPU path anyway, and blocking
    on missing data would strand users over a probe hiccup.
    """
    floor = ASR_VRAM_FLOORS_MB.get(model_key)
    if not floor:
        return True, 0, 0
    try:
        info = detect_gpu()
        have = int(info.get("vram_mb") or 0)
        vendor = info.get("vendor")
    except Exception:
        vendor, have = None, 0
    if vendor in (None, "none") or have <= 0:
        return True, floor, have
    return have >= floor, floor, have


_WEIGHT_SUFFIXES = (".safetensors", ".bin", ".nemo", ".ckpt", ".gguf",
                    ".onnx", ".pt", ".pth")


def _matching_files(snap: Path, patterns) -> list[Path]:
    out = []
    try:
        for f in snap.rglob("*"):
            try:
                if f.is_file() and any(fnmatch.fnmatch(f.name.lower(), p.lower())
                                       for p in patterns):
                    out.append(f)
            except OSError:
                continue
    except OSError:
        return []
    return out


def _snapshot_complete(snap: Path, spec: dict) -> bool:
    """True when the needed weight file(s) are present at the expected size."""
    files = _matching_files(snap, spec["patterns"])
    if not files:
        return False
    sizes = []
    for f in files:
        try:
            sizes.append(f.stat().st_size)
        except OSError:
            pass
    if not sizes:
        return False
    if spec.get("mode") == "sum":
        return sum(sizes) >= spec["min_bytes"]
    return max(sizes) >= spec["min_bytes"]


def _snapshot_has_weights(snap: Path) -> bool:
    """Fallback for models without an ASR_WEIGHTS spec."""
    try:
        for f in snap.rglob("*"):
            if f.suffix.lower() not in _WEIGHT_SUFFIXES:
                continue
            try:
                if f.is_file() and f.stat().st_size >= 50 * 1024 * 1024:
                    return True
            except OSError:
                continue
    except OSError:
        return False
    return False


def _asr_cache_dirs(repo: str) -> list[Path]:
    """Upstream cache dir plus the frozen mirror cache dir, when mirrored."""
    cache = Path.home() / ".cache" / "huggingface" / "hub"
    ids = [repo]
    try:
        mirror = hf_mirror()
        if mirror and "/" in repo:
            ids.append(f"{mirror}/{repo.split('/', 1)[1]}")
    except Exception:
        pass
    return [cache / ("models--" + rid.replace("/", "--")) for rid in ids]


def is_model_cached(model_key: str) -> bool:
    """Check if an ASR model's weights are already downloaded."""
    # A configured override (URL/zip/local path) has its own cache.
    status = override_status(model_key)
    if status in ("cached", "pending"):
        return status == "cached"

    info = ASR_MODELS.get(model_key)
    if not info:
        return False
    repo = info.get("repo", "")
    if not repo:
        return False

    spec = ASR_WEIGHTS.get(model_key)
    for model_dir in _asr_cache_dirs(repo):
        snapshots = model_dir / "snapshots"
        if not snapshots.is_dir():
            continue
        try:
            for snap in snapshots.iterdir():
                if not snap.is_dir():
                    continue
                ok = (_snapshot_complete(snap, spec) if spec
                      else _snapshot_has_weights(snap))
                if ok:
                    return True
        except OSError:
            continue
    return False


def _demucs_hf_ids(model_name: str) -> list[str]:
    """Upstream HF repo plus the frozen mirror repo, when configured."""
    hf = _DEMUCS_HF.get(model_name)
    if not hf:
        return []
    repo = hf[0]
    ids = [repo]
    try:
        mirror = hf_mirror()
    except Exception:
        mirror = ""
    if mirror:
        ids.append(f"{mirror}/{repo.split('/', 1)[1]}")
    return ids


def _is_demucs_cached(model_name: str) -> bool:
    """Check if a Demucs model exists (HF hub cache or legacy torch hub)."""
    try:
        if override_cached(model_name):
            return True
    except Exception:
        pass

    files = (_DEMUCS_HF.get(model_name) or ("", []))[1]
    if files:
        for repo_id in _demucs_hf_ids(model_name):
            snapshots = (Path.home() / ".cache" / "huggingface" / "hub"
                         / ("models--" + repo_id.replace("/", "--")) / "snapshots")
            if snapshots.is_dir():
                for snap in snapshots.iterdir():
                    try:
                        if all((snap / f).stat().st_size >= 80_000_000
                               for f in files):
                            return True
                    except OSError:
                        continue

    files = _DEMUCS_FILES.get(model_name)
    if not files:
        return False
    ckpt_dir = Path.home() / ".cache" / "torch" / "hub" / "checkpoints"
    for f in files:
        try:
            if (ckpt_dir / f).stat().st_size < 80_000_000:
                return False
        except OSError:
            return False
    return True


def _delete_demucs_cache(model_name: str) -> None:
    """Delete Demucs files from the HF hub cache and the legacy torch hub."""
    for repo_id in _demucs_hf_ids(model_name):
        d = (Path.home() / ".cache" / "huggingface" / "hub"
             / ("models--" + repo_id.replace("/", "--")))
        if d.exists():
            shutil.rmtree(d, ignore_errors=True)

    ckpt_dir = Path.home() / ".cache" / "torch" / "hub" / "checkpoints"
    for f in _DEMUCS_FILES.get(model_name, []):
        try:
            (ckpt_dir / f).unlink(missing_ok=True)
        except OSError:
            pass


def _is_roformer_cached() -> bool:
    """Check if the BS-RoFormer checkpoint exists in the persistent cache."""
    try:
        if override_cached("roformer_best"):
            return True
    except Exception:
        pass
    model_path = SEPARATOR_MODEL_DIR / ROFORMER_MODEL
    try:
        return model_path.stat().st_size >= 600_000_000
    except OSError:
        return False


def get_all_models_status() -> list:
    """Return status of all models (ASR + Demucs) for the Manage Models UI."""
    models = []
    for key, info in ASR_MODELS.items():
        # Skip Qwen3 aligner sub-models — they share the same repo
        if "aligner_repo" in info:
            # Check if the aligner is cached separately
            aligner_cached = False
            aligner_repo = info["aligner_repo"]
            cache_dir = Path.home() / ".cache" / "huggingface" / "hub"
            aligner_cache = cache_dir / ("models--" + aligner_repo.replace("/", "--"))
            if aligner_cache.exists():
                snapshots = aligner_cache / "snapshots"
                aligner_cached = snapshots.exists() and any(snapshots.iterdir())

        models.append({
            "key": key,
            "type": "asr",
            "label": info["label"],
            "size": info["size"],
            "cached": is_model_cached(key),
        })

    for key, info in DEMUCS_MODELS.items():
        models.append({
            "key": key,
            "type": "demucs",
            "label": info["label"],
            "size": info["size"],
            "cached": _is_demucs_cached(key),
        })

    for key, info in ROFORMER_MODELS.items():
        models.append({
            "key": key,
            "type": "roformer",
            "label": info["label"],
            "size": info["size"],
            "cached": _is_roformer_cached(),
        })

    return models


def _run_auto_time_python(code: str, *args, timeout: int = 3600) -> None:
    """Run a snippet in the Auto-Time interpreter (the app process has no Auto-Time deps)."""
    import subprocess
    r = subprocess.run(
        [resolve_auto_time_python(), "-s", "-c", code, *args],
        capture_output=True, text=True, timeout=timeout, env=auto_time_env(),
    )
    if r.returncode != 0:
        detail = (r.stderr or r.stdout or "").strip()[-500:]
        raise RuntimeError(detail or f"exit {r.returncode}")


def download_model(model_key: str, progress_cb=None) -> dict:
    status = _download_model_impl(model_key, progress_cb)
    print(f"[ModelDownload] {model_key} -> {json.dumps(status)}", flush=True)
    return status


def _download_model_impl(model_key: str, progress_cb=None) -> dict:
    """Download an ASR or Demucs model. Returns status dict."""
    # Any configured override wins: materialize it (download/extract if needed).
    default_repo = ""
    if model_key in ASR_MODELS:
        default_repo = ASR_MODELS[model_key].get("repo", "")
    elif model_key in ROFORMER_MODELS:
        default_repo = ROFORMER_MODEL
    src = resolve_model_source(model_key, default_repo, progress_cb=progress_cb)
    if src["kind"] in ("dir", "file"):
        return {"status": "ok", "message": src["value"]}

    # ASR models
    if model_key in ASR_MODELS:
        info = ASR_MODELS[model_key]
        repo = info.get("repo", "")
        if not repo:
            return {"status": "error", "message": "No repo specified"}

        try:
            mirror = hf_mirror()
            _snapshot_download_with_fallback(src["value"] if src["kind"] == "hf" else repo, mirror, progress_cb=progress_cb)
            # Also download aligner if present
            aligner_repo = info.get("aligner_repo")
            if aligner_repo:
                _snapshot_download_with_fallback(aligner_repo, mirror)
            return {"status": "ok"}
        except Exception as e:
            return {"status": "error", "message": str(e)}

    # Demucs models (run in the Auto-Time interpreter; the app process has no demucs)
    if model_key in DEMUCS_MODELS:
        try:
            if src["kind"] == "dir":
                _run_auto_time_python(
                    "import sys\n"
                    "from pathlib import Path\n"
                    "from demucs.pretrained import get_model\n"
                    "get_model(sys.argv[1], repo=Path(sys.argv[2]))\n",
                    model_key, src["value"])
            else:
                mirror = hf_mirror()
                _run_auto_time_python(
                    "import sys\n"
                    "from demucs.pretrained import get_model\n"
                    "try:\n"
                    "    get_model(sys.argv[1])\n"
                    "except Exception:\n"
                    "    get_model(sys.argv[2])\n",
                    f"hf://{mirror}/{model_key}" if mirror else model_key,
                    model_key)
            if not _is_demucs_cached(model_key):
                return {"status": "error",
                        "message": "Download finished but the checkpoint files were not found."}
            return {"status": "ok"}
        except Exception as e:
            return {"status": "error", "message": str(e)}

    # RoFormer models
    if model_key in ROFORMER_MODELS:
        try:
            if src["kind"] == "file":
                # Ensure the checkpoint sits where audio-separator looks.
                SEPARATOR_MODEL_DIR.mkdir(parents=True, exist_ok=True)
                target = SEPARATOR_MODEL_DIR / ROFORMER_MODEL
                if str(target) != src["value"] and not target.is_file():
                    shutil.copyfile(src["value"], target)
                return {"status": "ok"}
            _run_auto_time_python(
                "import os, sys\n"
                "from audio_separator.separator import Separator\n"
                "d = os.path.join(os.environ.get('XDG_CACHE_HOME', os.path.expanduser('~/.cache')), 'Aria', 'audio-separator')\n"
                "os.makedirs(d, exist_ok=True)\n"
                "s = Separator(model_file_dir=d, output_dir='/tmp')\n"
                "s.load_model(model_filename=sys.argv[1])\n",
                ROFORMER_MODEL)
            if not _is_roformer_cached():
                return {"status": "error",
                        "message": "Download finished but the checkpoint file was not found."}
            return {"status": "ok"}
        except Exception as e:
            return {"status": "error", "message": str(e)}

    return {"status": "error", "message": f"Unknown model: {model_key}"}


def delete_model(model_key: str) -> dict:
    """Delete a cached model from disk. Returns status dict."""
    # Any configured override clears its own cache folder.
    delete_override_cache(model_key)

    # ASR models
    if model_key in ASR_MODELS:
        info = ASR_MODELS[model_key]
        repo = info.get("repo", "")
        cache_dir = Path.home() / ".cache" / "huggingface" / "hub"

        try:
            if repo:
                for model_dir in _asr_cache_dirs(repo):
                    if model_dir.exists():
                        shutil.rmtree(model_dir)

            # Also delete aligner if present
            aligner_repo = info.get("aligner_repo")
            if aligner_repo:
                # Only delete if no other model uses this aligner
                other_users = [k for k, v in ASR_MODELS.items()
                               if v.get("aligner_repo") == aligner_repo and k != model_key]
                all_cached = all(is_model_cached(k) for k in other_users)
                if not other_users or not all_cached:
                    for aligner_cache in _asr_cache_dirs(aligner_repo):
                        if aligner_cache.exists():
                            shutil.rmtree(aligner_cache)

            return {"status": "ok"}
        except Exception as e:
            return {"status": "error", "message": str(e)}

    # Demucs models
    if model_key in DEMUCS_MODELS:
        try:
            _delete_demucs_cache(model_key)
            return {"status": "ok"}
        except Exception as e:
            return {"status": "error", "message": str(e)}

    # RoFormer models
    if model_key in ROFORMER_MODELS:
        try:
            model_path = SEPARATOR_MODEL_DIR / ROFORMER_MODEL
            if model_path.exists():
                model_path.unlink()
            return {"status": "ok"}
        except Exception as e:
            return {"status": "error", "message": str(e)}

    return {"status": "error", "message": f"Unknown model: {model_key}"}


def _configure_torch_gpu():
    """Configure PyTorch + MIOpen/cuDNN for best GPU performance.

    Torch itself never loads in this process (Auto-Time runs in worker subprocesses),
    so we only log the detected platform here using torch-free GPU detection."""
    try:
        info = detect_gpu()
        if info.get("vendor") not in (None, "none"):
            logging.getLogger(__name__).info(
                "GPU: %s available - using default MIOpen solvers",
                info.get("name", "unknown"),
            )
    except Exception:
        pass


_SNAPSHOT_PROGRESS_CODE = r"""
import sys
from huggingface_hub import HfApi, hf_hub_download
repo = sys.argv[1]
info = HfApi().model_info(repo, files_metadata=True)
items = []
for s in (info.siblings or []):
    lfs = getattr(s, "lfs", None)
    sz = (lfs.size if lfs else None) or s.size or 0
    items.append((s.rfilename, int(sz)))
total = sum(sz for _, sz in items) or 0
done = 0
state = {"base": 0, "last": -1}
try:
    from tqdm.auto import tqdm as _tqdm
except Exception:
    _tqdm = None
if _tqdm is not None:
    class P(_tqdm):
        def update(self, n=1):
            r = super().update(n)
            cur = state["base"] + int(self.n)
            pct = int(cur * 100 / total) if total else 0
            if pct != state["last"]:
                state["last"] = pct
                print("ARIA_PROGRESS %d %d" % (cur, total), flush=True)
            return r
else:
    P = None
for name, sz in items:
    state["base"] = done
    try:
        if P is not None:
            hf_hub_download(repo, name, tqdm_class=P)
        else:
            hf_hub_download(repo, name)
    except TypeError:
        hf_hub_download(repo, name)
    done += sz
    print("ARIA_PROGRESS %d %d" % (done, total), flush=True)
print("ARIA_DONE", flush=True)
"""


def _snapshot_download_with_fallback(repo: str, mirror: str = "",
                                     progress_cb=None) -> str:
    """Download an HF repo into the shared cache, streaming byte progress.

    The app process has no huggingface_hub, so this runs in the Auto-Time interpreter.
    Mirrors first, then upstream. progress_cb(done_bytes, total_bytes).
    """
    import subprocess
    candidates = []
    if mirror and "/" in repo:
        alt = mirror_repo(repo, mirror)
        if alt != repo:
            candidates.append(alt)
    if repo not in candidates:
        candidates.append(repo)

    last = ""
    for c in candidates:
        try:
            proc = subprocess.Popen(
                [resolve_auto_time_python(), "-s", "-c", _SNAPSHOT_PROGRESS_CODE, c],
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=True, env=auto_time_env(),
            )
        except Exception as e:
            last = str(e)
            print(f"[Auto-Time] download failed from {c} ({e})", flush=True)
            continue
        tail = []
        for line in proc.stdout:
            line = line.rstrip()
            if line.startswith("ARIA_PROGRESS "):
                try:
                    _, d, t = line.split()
                    if progress_cb:
                        progress_cb(int(d), int(t))
                except Exception:
                    pass
            elif line:
                tail.append(line)
                if len(tail) > 40:
                    tail.pop(0)
        rc = proc.wait()
        if rc == 0:
            return c
        last = " | ".join(tail[-3:])
        print(f"[Auto-Time] download failed from {c} ({last})", flush=True)
    raise RuntimeError(f"model download failed for {repo}: {last}")


def _probe_torch_info():
    """Query the Auto-Time Python environment for its installed torch variant.

    Runs as a tiny subprocess so the app's own process never imports torch
    (which would conflict with QWebEngine's GPU and can't work in a bundled
    build where torch lives in the on-demand venv). Returns a dict or None.
    """
    import subprocess
    probe = (
        "import json,sys\n"
        "try:\n"
        " import torch\n"
        " hip=getattr(torch.version,'hip',None)\n"
        " cuda=torch.version.cuda or ''\n"
        " xpu=bool(getattr(torch,'xpu',None) and torch.xpu.is_available())\n"
        " if hip: v='rocm'+str(hip)[:5]\n"
        " elif torch.cuda.is_available(): v='cuda'+str(cuda)[:4] if cuda else 'cuda'\n"
        " elif xpu: v='xpu'\n"
        " else: v='cpu'\n"
        " print(json.dumps({'ok':1,'version':torch.__version__,'variant':v,'device':v}))\n"
        "except Exception as e:\n"
        " print(json.dumps({'ok':0,'error':str(e)}))\n"
    )
    try:
        out = subprocess.run(
            [resolve_auto_time_python(), "-s", "-c", probe],
            capture_output=True, text=True, timeout=30,
            env=auto_time_env(),
        )
        stdout = (out.stdout or "").strip()
        if not stdout:
            return None
        data = json.loads(stdout.splitlines()[-1])
        return data if data.get("ok") else None
    except Exception:
        return None


def _norm_variant(v):
    """Normalize torch/GPU variant spellings for comparison.

    The probe reports e.g. 'rocm7.0.5' (from torch.version.hip) or
    'cuda12.4' (from torch.version.cuda), while the detector reports
    'rocm7.0' or 'cu124'. Compare on the accelerator family + major.minor,
    so a ROCm patch release does not look like a mismatched install and
    trigger a multi-GB reinstall.
    """
    s = str(v or "").lower().replace("+", "").strip()
    if s.startswith("cuda"):
        return "cu" + s[4:].replace(".", "")
    if s.startswith("rocm"):
        match = re.match(r"rocm(\d+)(?:\.(\d+))?", s)
        if match:
            return f"rocm{match.group(1)}.{match.group(2) or '0'}"
        return s
    return s.replace(".", "")



def check_torch_status():
    """Check if torch is installed and matches detected GPU.
    Returns dict: {installed, variant, matches_gpu, gpu_info, message}
    """
    gpu_info = detect_gpu()
    target_variant = gpu_info["torch_variant"]

    data = _probe_torch_info()
    if data:
        installed_variant = data["variant"]
        ni, nt = _norm_variant(installed_variant), _norm_variant(target_variant)
        # Match when identical after normalization, or when the probe could
        # only report a versionless accelerator family ('cuda', 'rocm') of
        # the right kind. Never let 'cpu' pass for an accelerator target.
        _re = re.compile(r"^(cu|rocm)$")
        matches = ni == nt or bool(_re.match(ni)) and nt.startswith(ni)
        msg = f"Torch {data['version']} ({data['device']}) on {gpu_info['name']}"
        if not matches:
            msg = (f"Torch {data['version']} ({data['device']}) doesn't match "
                   f"your {gpu_info['name']} - need {target_variant}")

        return {
            "installed": True,
            "variant": installed_variant,
            "matches_gpu": matches,
            "gpu_info": gpu_info,
            "message": msg,
        }
    return {
        "installed": False,
        "variant": None,
        "matches_gpu": False,
        "gpu_info": gpu_info,
        "message": f"No PyTorch found. Detected {gpu_info['name']}.",
    }


def _get_device():
    """Auto-detect best available device for PyTorch, honoring the auto_time_device
    config override (auto/cuda/cpu). Uses torch-free GPU detection so the
    app's own process never imports torch."""
    try:
        import json
        cfg = _CONFIG_FILE
        if cfg.is_file():
            data = json.loads(cfg.read_text(encoding="utf-8"))
            forced = str(data.get("auto_time_device") or "auto").lower()
            if forced in ("cuda", "cpu"):
                return forced
    except Exception:
        pass
    try:
        info = detect_gpu()
        tv = info.get("torch_variant")
        # iGPUs report torch_variant "cpu" (no reliable ROCm/XPU), so stay on
        # the CPU path. Only discrete GPUs take the CUDA/ROCm path.
        if info.get("vendor") not in (None, "none") and tv != "cpu":
            return "cuda"
    except Exception:
        pass
    return "cpu"


def _detect_backends():
    """Detect which ASR backends are installed in the Auto-Time Python environment.

    Runs as a tiny subprocess against the on-demand venv python (like
    _probe_torch_info). The Auto-Time packages live in the venv, NOT on the app's
    own sys.path (they are excluded from the frozen bundle), so importlib
    in this process would always report them missing — which made the
    setup check prompt a reinstall on every launch.
    """
    import subprocess
    probe = (
        "import json, importlib.util\n"
        "r = {}\n"
        "for k, m in [('qwen3', 'qwen_asr'), ('parakeet', 'nemo'),\n"
        "             ('librosa', 'librosa'), ('separator', 'audio_separator')]:\n"
        "    try:\n"
        "        r[k] = importlib.util.find_spec(m) is not None\n"
        "    except Exception:\n"
        "        r[k] = False\n"
        "print(json.dumps(r))\n"
    )
    try:
        out = subprocess.run(
            [resolve_auto_time_python(), "-s", "-c", probe],
            capture_output=True, text=True, timeout=30,
            env=auto_time_env(),
        )
        stdout = (out.stdout or "").strip()
        if stdout:
            return json.loads(stdout.splitlines()[-1])
    except Exception:
        pass
    return {"qwen3": False, "parakeet": False, "librosa": False, "separator": False}


def check_auto_time_backends():
    """Check which ASR backends are installed.
    Returns dict for UI display.
    """
    backends = _detect_backends()
    device = _get_device()
    available = []
    missing = []

    for name in ("qwen3", "parakeet"):
        if backends.get(name):
            available.append(name)
        else:
            missing.append(name)

    # Vocal separation needs both librosa and audio_separator in the venv;
    # if either is missing the Auto-Time pipeline dies with an import error.
    sep_available = bool(backends.get("librosa") and backends.get("separator"))

    return {
        "backends": backends,
        "available": available,
        "missing": missing,
        "device": device,
        "any_available": any(backends.get(n) for n in ("qwen3", "parakeet")),
        "sep_available": sep_available,
    }


class AutoTimeBackend:
    """Manages Demucs and multi-backend ASR models, provides transcription pipeline."""

    def __init__(
        self,
        device: str = "auto",
        progress_callback: Optional[Callable[[str, float], None]] = None,
    ):
        self.device = device if device != "auto" else _get_device()
        self.sep_device = self.device
        _configure_torch_gpu()

        self.backends = _detect_backends()

        self.progress_callback = progress_callback or (lambda msg, pct: None)
        self._separator = None
        self._separator_model_name = None
        self._roformer_separator = None
        self._asr_proc = None  # Track ASR subprocess for cancellation
        self._sep_proc = None  # Track separation subprocess for cancellation
        self._cancel_event = None  # Set by WebBridge for cooperative cancellation
        self._run_threads = None  # Per-run CPU thread cap chosen by auto_time_memory
        self._run_chunk_s = 0     # Per-run audio block size (0 = whole file)

    def _kill_asr_proc(self):
        """Kill the ASR subprocess tree if running."""
        proc = self._asr_proc
        if proc and proc.poll() is None:
            try:
                import signal
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                try:
                    proc.kill()
                except Exception:
                    pass
        self._asr_proc = None

    def _kill_sep_proc(self):
        """Kill the separation subprocess tree if running."""
        proc = self._sep_proc
        if proc and proc.poll() is None:
            try:
                import signal
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                try:
                    proc.kill()
                except Exception:
                    pass
        self._sep_proc = None

    def _kill_all_subprocesses(self):
        """Kill all subprocesses (separation + ASR) for cancellation."""
        self._kill_sep_proc()
        self._kill_asr_proc()

    @property
    def _device_label(self):
        if self.device == "cuda":
            try:
                info = detect_gpu()
                if info.get("torch_variant", "").startswith("rocm"):
                    return "cuda (ROCm/HIP)"
            except Exception:
                pass
        return self.device

    def _report(self, message: str, percent: float = -1):
        logger.info(message)
        self.progress_callback(message, percent)

    def _check_cancelled(self):
        """Raise if the operation was cancelled."""
        if self._cancel_event and self._cancel_event.is_set():
            _tid = threading.current_thread().name
            print(f"[DBG Cancel] {_tid} _check_cancelled: cancel_event IS SET — raising RuntimeError('Cancelled')", flush=True)
            raise RuntimeError("Cancelled")

    def _start_watchdog(self, pid):
        cap = auto_time_memory.effective_cap_mb()
        if not cap:
            return None
        try:
            wd = _MemoryWatchdog(pid, cap)
            wd.start()
            return wd
        except Exception:
            return None

    def _finish_watchdog(self, wd):
        if wd is None:
            return
        wd.stop()
        wd.join(timeout=1.5)
        print(f"[Auto-Time] worker peak RSS {wd.peak_mb:.0f} MB "
              f"(limit {wd.cap_mb} MB)", flush=True)

    def _memory_limit_error(self, cap_mb):
        return (
            f"Auto-Time stopped: it exceeded the {auto_time_memory.format_mb(cap_mb)} "
            "memory limit. Lower the model, disable vocal separation, or raise "
            "the limit in Settings -> Lyrics -> Auto-Time.")

    # ── Vocal separation (runs in subprocess to protect GPU state) ──

    def _run_separation_subprocess(self, audio_path, separator_type, demucs_model):
        """Run vocal separation in a subprocess. Returns vocals_path.

        Separation runs in a subprocess because:
        - terminate() on a thread corrupts ROCm GPU state permanently
        - terminate() on a subprocess cleanly kills the process + GPU context
        - After cancel, the main process can start a fresh subprocess with clean GPU
        """
        import re
        import subprocess

        _tid = threading.current_thread().name
        self._report(f"Starting vocal separation ({separator_type})...", 0)

        # Resolve model-source overrides for the requested separator.
        demucs_repo = ""   # local dir for get_model(name, repo=dir)
        demucs_hf = ""     # HF namespace name (yourname/htdemucs_ft)
        roformer_file = ""  # local .ckpt path
        if separator_type == "demucs":
            src = resolve_model_source(demucs_model, demucs_model)
            if src["kind"] == "hf":
                demucs_hf = src["value"]
            elif src["kind"] == "dir":
                demucs_repo = src["value"]
        elif separator_type == "roformer":
            src = resolve_model_source("roformer_best", ROFORMER_MODEL)
            if src["kind"] == "file":
                roformer_file = src["value"]

        cmd = json.dumps({
            "command": "separate",
            "audio_path": audio_path,
            "separator_type": separator_type,
            "demucs_model": demucs_model,
            "demucs_repo": demucs_repo,
            "demucs_hf": demucs_hf,
            "roformer_file": roformer_file,
            "device": getattr(self, "sep_device", self.device),
            "output_dir": tempfile.gettempdir(),
        })

        worker_script = worker_script_path("_sep_worker.py")
        log_path = _worker_log_path("sep-worker.log")
        try:
            log_fp = open(log_path, "a", buffering=1)
        except Exception:
            log_fp = None
        proc = subprocess.Popen(
            [resolve_auto_time_python(), "-s", "-u", worker_script, cmd],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
            env=_auto_time_worker_env(getattr(self, "_run_threads", None), getattr(self, "_run_chunk_s", 0)),
        )
        self._sep_proc = proc
        watchdog = self._start_watchdog(proc.pid)

        # Read stderr in a background thread for real-time progress
        stderr_lines = []
        def _reader():
            for line in proc.stderr:
                line = line.rstrip()
                stderr_lines.append(line)
                if log_fp is not None:
                    try:
                        log_fp.write(line + "\n")
                    except Exception:
                        pass
                print(f"[DBG Sep-Worker] {line}", flush=True)
                # Parse tqdm progress: " 49%|████▉     | 20/41 [00:31<00:29,  1.41s/it]"
                m = re.search(r'(\d+)%\|', line)
                if m:
                    pct = int(m.group(1))
                    # Distinguish model-load downloads (iB/s) from audio
                    # chunk processing (it/s). The audio-separator library
                    # uses one tqdm bar per phase; the suffix tells us which.
                    if 'iB/s' in line:
                        phase_msg = f"Loading model... {pct}%"
                    else:
                        phase_msg = f"Separating vocals... {pct}%"
                    # Map 0-100% separation progress to 0-40% of overall pipeline
                    self._report(phase_msg, pct * 0.4)

        reader_thread = threading.Thread(target=_reader, daemon=True)
        reader_thread.start()

        try:
            proc.wait(timeout=600)
        except Exception:
            self._kill_sep_proc()
            reader_thread.join(timeout=2)
            self._finish_watchdog(watchdog)
            if log_fp is not None:
                try:
                    log_fp.close()
                except Exception:
                    pass
            raise RuntimeError("Vocal separation cancelled")

        reader_thread.join(timeout=2)
        self._finish_watchdog(watchdog)
        self._sep_proc = None
        if log_fp is not None:
            try:
                log_fp.close()
            except Exception:
                pass

        stdout_data = proc.stdout.read()

        if watchdog is not None and watchdog.hit:
            raise RuntimeError(self._memory_limit_error(watchdog.cap_mb))

        if proc.returncode == -15:
            raise RuntimeError("Cancelled")
        if proc.returncode == -9:
            if self._cancel_event and self._cancel_event.is_set():
                raise RuntimeError("Cancelled")
            raise RuntimeError(
                "Separation worker was killed (SIGKILL) — likely out of memory. "
                f"Log: {log_path}")

        if proc.returncode != 0:
            joined = "\n".join(stderr_lines)
            try:
                tail = _read_tail(log_path)
            except Exception:
                tail = ""
            if (getattr(self, "sep_device", self.device) != "cpu"
                    and ("rocBLAS error" in joined or "TensileLibrary" in joined
                         or "rocBLAS error" in tail or "TensileLibrary" in tail
                         or "istft" in joined or "window overlap add" in joined
                         or "istft" in tail or "window overlap add" in tail)):
                self.sep_device = "cpu"
                self._report("GPU separation failed; retrying on CPU...", 0)
                print("[DBG Sep] ROCm separation failed; retrying on CPU", flush=True)
                return self._run_separation_subprocess(audio_path, separator_type, demucs_model)
            print(f"[DBG Sep] stdout: {stdout_data[:2000] if stdout_data else '(empty)'}", flush=True)
            print(f"[DBG Sep] full stderr ({len(stderr_lines)} lines):", flush=True)
            for line in stderr_lines:
                print(f"  [DBG Sep] {line}", flush=True)
            last_lines = '\n'.join(stderr_lines[-30:]) if stderr_lines else f"exit code {proc.returncode}"
            raise RuntimeError(
                f"Separation failed (exit {proc.returncode}):\n{last_lines}\n"
                f"(full log: {log_path})")

        stdout_lines = stdout_data.strip().split('\n')
        json_line = stdout_lines[-1] if stdout_lines else ''

        try:
            output = json.loads(json_line)
        except json.JSONDecodeError:
            raise RuntimeError(f"Separation returned invalid JSON:\n{stdout_data[:500]}")

        if "error" in output:
            raise RuntimeError(f"Separation error: {output['error']}")

        vocals_path = output.get("vocals_path")
        if not vocals_path or not os.path.isfile(vocals_path):
            raise RuntimeError(f"Separation produced no vocals file: {vocals_path}")

        self._report("Vocal separation complete", 40)
        return vocals_path

    # ── Qwen3-ASR ──

    # ── Unified transcribe ──

    def load_model(self, model_key: str = DEFAULT_ASR_MODEL):
        """Verify ASR model is available. Actual loading happens in subprocess."""
        info = ASR_MODELS.get(model_key)
        if not info:
            raise ValueError(f"Unknown model key: {model_key}")

        engine = info["engine"]
        if not self.backends.get(engine):
            raise RuntimeError(
                f"{info['label']} is not installed.\n\n"
                f"Open Auto-Time and run Auto-Time Setup to install it."
            )

        # Verify model is cached (will be downloaded on first use in subprocess)
        self._report(f"Verifying {info['label']} is cached...", 0)
        if is_model_cached(model_key):
            self._report(f"{info['label']} is cached and ready", 100)
        else:
            self._report(f"{info['label']} will be downloaded on first use", 100)

    def transcribe(
        self,
        audio_path: str,
        language: Optional[str] = None,
        model_key: str = DEFAULT_ASR_MODEL,
    ) -> list[dict]:
        """Transcribe audio with word-level timestamps.

        Runs in a subprocess to avoid QWebEngine GPU + NeMo CUDA heap corruption.
        """
        info = ASR_MODELS.get(model_key)
        if not info:
            raise ValueError(f"Unknown model key: {model_key}")

        self._report(f"Starting ASR ({info['label']}) in subprocess...", 40)

        # Resolve the model source: an override may point at a local
        # dir/file (download/extract happens here), else use the HF repo
        # (mirror applied). The worker just loads whatever we hand it.
        src = resolve_model_source(model_key, info["repo"])
        repo = ""
        model_path = ""
        if src["kind"] == "hf":
            repo = src["value"]
        elif src["kind"] in ("dir", "file"):
            model_path = src["value"]

        cmd = json.dumps({
            "command": "transcribe",
            "audio_path": audio_path,
            "model_key": model_key,
            "language": language or "",
            "device": self.device,
            "repo": repo,
            "model_path": model_path,
            "mirror": hf_mirror(),
        })

        import subprocess
        worker_script = worker_script_path("_asr_worker.py")
        log_path = _worker_log_path("asr-worker.log")
        # Redirect the worker's stderr straight to the persistent file (the
        # child inherits the fd) so a native crash survives even if the app's
        # terminal/process goes away. stdout stays piped for the JSON result.
        try:
            log_fp = open(log_path, "ab")
        except Exception:
            log_fp = None
        proc = subprocess.Popen(
            [resolve_auto_time_python(), "-s", "-u", worker_script, cmd],
            stdout=subprocess.PIPE,
            stderr=log_fp if log_fp is not None else subprocess.PIPE,
            text=True,
            start_new_session=True,
            env=_auto_time_worker_env(getattr(self, "_run_threads", None), getattr(self, "_run_chunk_s", 0)),
        )
        if log_fp is not None:
            log_fp.close()  # the child has its own dup
        self._asr_proc = proc
        watchdog = self._start_watchdog(proc.pid)

        try:
            stdout_data, stderr_data = proc.communicate(timeout=600)
        except Exception:
            self._kill_asr_proc()
            self._finish_watchdog(watchdog)
            raise RuntimeError("Cancelled")

        self._finish_watchdog(watchdog)
        self._asr_proc = None

        # The watchdog stops the worker before the kernel OOM-kills the session.
        if watchdog is not None and watchdog.hit:
            raise RuntimeError(self._memory_limit_error(watchdog.cap_mb))

        # SIGTERM means we cancelled it. SIGKILL may be our cancel OR the
        # kernel OOM killer — report the latter instead of a bogus "Cancelled".
        if proc.returncode == -15:
            raise RuntimeError("Cancelled")
        if proc.returncode == -9:
            if self._cancel_event and self._cancel_event.is_set():
                raise RuntimeError("Cancelled")
            raise RuntimeError(
                "ASR worker was killed (SIGKILL) — likely out of memory. "
                f"Log: {log_path}")

        if proc.returncode != 0:
            # Show the tail of the persistent worker log (native tracebacks
            # land there thanks to faulthandler in _asr_worker.py).
            tail = _read_tail(log_path) if log_fp is not None else (stderr_data or "")
            if (self.device != "cpu"
                    and ("rocBLAS error" in tail or "TensileLibrary" in tail)):
                self.device = "cpu"
                self._report("ROCm cannot run on this GPU; retrying transcription on CPU...", 40)
                print("[DBG ASR] rocBLAS failed for this GPU; retrying on CPU", flush=True)
                return self.transcribe(audio_path, language, model_key)
            lines = tail.strip().split('\n')
            relevant = [l for l in lines
                        if 'Memory access' in l or 'Error' in l or 'Traceback' in l
                        or 'Killed' in l or 'Segmentation' in l]
            detail = '\n'.join(relevant[-8:]) if relevant else tail[-800:]
            raise RuntimeError(
                f"ASR subprocess failed (exit {proc.returncode}):\n{detail}\n"
                f"(full log: {log_path})")

        # NeMo logs to stdout — JSON is the last line
        stdout_lines = stdout_data.strip().split('\n')
        json_line = stdout_lines[-1] if stdout_lines else ''

        try:
            output = json.loads(json_line)
        except json.JSONDecodeError:
            raise RuntimeError(f"ASR subprocess returned invalid JSON:\n{stdout_data[:500]}")

        if "error" in output:
            raise RuntimeError(f"ASR error: {output['error']}")

        words = output.get("words", [])
        print(f"[ASR] transcription elapsed {output.get('elapsed_s', '?')}s, device={self.device}")

        # Parakeet consistently produces timestamps ~300ms behind the audio.
        # Shift all word timings earlier by 300ms, clamped to 0.
        if words and model_key and model_key.startswith("parakeet"):
            OFFSET_S = 0.300
            for w in words:
                w["start"] = max(0.0, round(w["start"] - OFFSET_S, 3))
                w["end"]   = max(0.0, round(w["end"]   - OFFSET_S, 3))

        # Repair non-monotonic / displaced ASR word timestamps (some tracks
        # produce words whose start times are out of chronological order).
        words = sanitize_word_order(words)

        self._report(f"Transcription complete: {len(words)} words", 100)
        return words

    # ── Combined pipeline ──

    def auto_time(
        self,
        audio_path: str,
        language: Optional[str] = None,
        model_key: str = DEFAULT_ASR_MODEL,
        use_demucs: bool = True,
        demucs_model: str = DEFAULT_DEMUCS_MODEL,
        separator_type: str = "demucs",
    ) -> list[dict]:
        """Full auto-time pipeline: optional vocal separation → ASR → word timestamps.

        The plan adapts to the configured memory limit (fewer CPU threads, then
        no vocal separation) so a job keeps running instead of being stopped
        outright. Both stages run in subprocesses so terminate() kills a process
        (clean) instead of a thread (corrupts GPU state).
        """
        try:
            vram_mb = int((detect_gpu() or {}).get("vram_mb") or 0)
        except Exception:
            vram_mb = 0
        plan = auto_time_memory.plan_for_run(
            model_key, use_demucs, separator_type, demucs_model,
            device=self.device, vram_mb=vram_mb)
        for note in plan.get("notes") or []:
            self._report(note, 0)
        use_demucs = plan.get("use_demucs", use_demucs)
        self._run_threads = plan.get("threads", 0)
        self._run_chunk_s = plan.get("chunk_s", 0)

        try:
            return self._auto_time_run(
                audio_path, language, model_key, use_demucs,
                demucs_model, separator_type)
        except RuntimeError as e:
            # Last resort: a worker still exceeded the cap. Retry once with the
            # lightest plan (no separation, 1 thread) so the user still gets a
            # result instead of just a stop.
            if "memory limit" in str(e).lower() and (use_demucs or self._run_threads != 1):
                self._report(
                    "Memory limit reached — retrying with vocal separation off "
                    "and 1 CPU thread...", 0)
                self._run_threads = 1
                self._run_chunk_s = 10
                return self._auto_time_run(
                    audio_path, language, model_key, False,
                    demucs_model, separator_type)
            raise
        finally:
            self._run_threads = None
            self._run_chunk_s = 0

    def _auto_time_run(self, audio_path, language, model_key, use_demucs,
                       demucs_model, separator_type):
        process_path = audio_path
        vocals_path = None

        if use_demucs:
            self._check_cancelled()
            self._report("Step 1/2: Vocal separation", 0)
            vocals_path = self._run_separation_subprocess(
                audio_path, separator_type, demucs_model,
            )
            self._check_cancelled()
            process_path = vocals_path
            self._report("Step 2/2: Transcription", 40)

        self._check_cancelled()
        words = self.transcribe(process_path, language=language, model_key=model_key)

        if use_demucs and vocals_path:
            try:
                os.unlink(vocals_path)
            except Exception:
                pass

        return words


def _iso_to_lang_name(code: str) -> Optional[str]:
    """Convert ISO 639-1 code to the English language name Qwen3-ASR expects."""
    ISO_MAP = {
        "en": "English", "zh": "Chinese", "ja": "Japanese", "ko": "Korean",
        "fr": "French", "de": "German", "es": "Spanish", "pt": "Portuguese",
        "ru": "Russian", "it": "Italian", "ar": "Arabic", "th": "Thai",
        "vi": "Vietnamese", "id": "Indonesian", "nl": "Dutch", "sv": "Swedish",
        "da": "Danish", "fi": "Finnish", "pl": "Polish", "cs": "Czech",
        "tr": "Turkish", "hi": "Hindi", "ms": "Malay", "el": "Greek",
        "hu": "Hungarian", "ro": "Romanian", "no": "Norwegian",
    }
    return ISO_MAP.get(code.lower())


def sanitize_word_order(words: list[dict]) -> list[dict]:
    """Repair non-monotonic / displaced ASR word timestamps in place.

    Some tracks produce word lists whose start times are out of chronological
    order (e.g. one word timestamped ~1s later than the words around it), and
    neither Align nor Replace repairs bad *matched* transcript timestamps.
    No per-word confidence is available from nemo/qwen, so we trust the
    Longest Increasing Subsequence of start times as anchors and re-time the
    rest by interpolating each run evenly into the gap between its neighboring
    anchors — preserving spoken order while making the timeline monotonic.

    Steps:
      1. LIS of start times (strictly increasing) -> anchor indices.
      2. Re-time every non-anchor word by interpolating its run into the gap
         between the surrounding anchors. Runs that would span a real silence
         are capped so they stay compact near the previous anchor instead of
         drifting into empty space.
      3. Final forward clamp enforces strict monotonicity + a minimum duration
         across all words (in spoken order).

    Set ARIA_DEBUG_ASR=1 to dump the raw and sanitized word timestamps to
    ~/.cache/Aria/debug/ for tuning.
    """
    if not words:
        return words
    import bisect

    _debug_raw = None
    if os.environ.get("ARIA_DEBUG_ASR"):
        _debug_raw = [(w.get("start"), w.get("end"), w.get("word")) for w in words]

    n = len(words)
    starts = [float(w.get("start", 0.0) or 0.0) for w in words]

    # 1) LIS of start times, strictly increasing. Equal values keep the
    #    earliest occurrence (so a duplicated-timestamp run keeps its first
    #    word as the anchor, not the last).
    tails: list[float] = []
    tails_idx: list[int] = []
    prev = [-1] * n
    for i, s in enumerate(starts):
        pos = bisect.bisect_left(tails, s)
        if pos == len(tails):
            tails.append(s)
            tails_idx.append(i)
        elif s < tails[pos]:
            tails[pos] = s
            tails_idx[pos] = i
        else:
            continue
        prev[i] = tails_idx[pos - 1] if pos > 0 else -1

    anchor = set()
    k = tails_idx[-1] if tails_idx else -1
    while k != -1:
        anchor.add(k)
        k = prev[k]

    MIN_DUR = 0.05
    MAX_SPAN_BASE = 0.6
    MAX_SPAN_PER_WORD = 0.15

    def place_run(indices: list[int], space_start: float, space_end: float) -> None:
        if not indices:
            return
        count = len(indices)
        span = space_end - space_start
        if span < MIN_DUR * count:
            span = MIN_DUR * count
        cap = MAX_SPAN_BASE + MAX_SPAN_PER_WORD * count
        if span > cap:
            span = cap
        step = span / count
        for j, wi in enumerate(indices):
            w = words[wi]
            s = min(space_start + step * j, space_end)
            e = min(s + step, space_end)
            w["start"] = round(s, 3)
            w["end"] = round(max(e, s + MIN_DUR), 3)

    # 2) Interpolate non-anchor runs between anchors (spoken order).
    run: list[int] = []
    prev_anchor_end: float | None = None
    for i in range(n):
        if i in anchor:
            if run:
                if prev_anchor_end is not None:
                    space_start = prev_anchor_end
                else:
                    space_start = max(0.0, starts[i] - (len(run) * 0.15 + 0.5))
                place_run(run, space_start, starts[i])
                run = []
            prev_anchor_end = float(words[i]["end"])
        else:
            run.append(i)
    if run:
        space_start = prev_anchor_end if prev_anchor_end is not None else 0.0
        space_end = space_start + MAX_SPAN_BASE + MAX_SPAN_PER_WORD * len(run)
        place_run(run, space_start, space_end)

    # 3) Forward clamp: strict monotonicity + min duration in spoken order.
    prev_end = 0.0
    for w in words:
        if w["start"] < prev_end:
            w["start"] = prev_end
        if w["end"] < w["start"] + MIN_DUR:
            w["end"] = w["start"] + MIN_DUR
        w["start"] = round(float(w["start"]), 3)
        w["end"] = round(float(w["end"]), 3)
        prev_end = w["end"]

    if _debug_raw is not None:
        try:
            dbg = Path(os.environ.get("XDG_CACHE_HOME", str(Path.home() / ".cache"))) / "Aria" / "debug"
            dbg.mkdir(parents=True, exist_ok=True)
            (dbg / "asr_raw.json").write_text(
                json.dumps(_debug_raw), encoding="utf-8")
            (dbg / "asr_sanitized.json").write_text(
                json.dumps([(w["start"], w["end"], w.get("word")) for w in words], indent=1),
                encoding="utf-8")
        except Exception:
            pass

    return words
