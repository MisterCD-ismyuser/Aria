"""QWebChannel bridge — exposes Auto-Time backend to JavaScript."""

import json
import logging
import os
import subprocess
import shutil
import sys
import sysconfig
import threading
import time
import traceback
from pathlib import Path

from PyQt6.QtCore import QObject, pyqtSlot, pyqtSignal, QThread, QTimer
from PyQt6.QtWidgets import QFileDialog
from PyQt6.QtGui import QFontDatabase

from app.auto_time_backend import (
    AutoTimeBackend, ASR_MODELS, DEMUCS_MODELS, ROFORMER_MODELS, DEFAULT_ASR_MODEL,
    DEFAULT_DEMUCS_MODEL,
    check_torch_status, check_auto_time_backends, is_model_cached,
    get_all_models_status, download_model, delete_model,
    check_vram_for_model,
)
from app.gpu_detect import (
    detect_gpu, get_torch_install_args, runtime_variant,
)
from app._binaries import resolve_auto_time_python, ensure_auto_time_venv, auto_time_env
from app import USER_AGENT
from app.library import (
    init_db, get_library_json, get_song, get_song_by_path,
    search_songs, insert_song, update_song, delete_song,
    set_rating, set_favorite, set_exclude_from_smart_dj, record_play, get_song_count,
    get_home_banner, get_home_stats, get_most_played, get_smart_dj, detect_audio_features,
    missing_metadata_fields, count_songs_needing_online_lookup,
    get_album_mbid, set_album_mbid, purge_missing_files,
    probe_file_tags, update_album_metadata, get_album_song_count, get_album_songs,
    get_artists, get_albums_by_artist, get_all_albums, get_album_metadata, get_album_artist_count,
    get_artist_mbid, store_artist_mbid, get_top_songs_by_artist,
    get_lyrics, update_lyrics, export_cached_lyrics, count_unexported_lyrics,
    create_playlist, get_playlists, rename_playlist, delete_playlist, reorder_playlists,
    set_playlist_color,
    get_playlist_songs, add_song_to_playlist, remove_song_from_playlist,
    reorder_playlist, set_playlist_cover, save_playlist_cover,
)
from app.metadata import EnhancementWorker
from app.audio_service import AudioService
from app.cd import detect as cd_detect

logger = logging.getLogger(__name__)

from app.paths import (
    CONFIG_DIR as _CONFIG_DIR,
    CONFIG_FILE as _CONFIG_FILE,
    EDITOR_HISTORY_FILE as _HISTORY_FILE,
    EDITOR_SESSION_FILE as _SESSION_FILE,
    THEMES_FILE as _THEMES_FILE,
    RADIO_FAVICON_DIR as _RADIO_FAVICON_DIR,
    RADIO_STATIONS_CACHE as _RADIO_STATIONS_CACHE,
    PLAYLIST_COVERS_DIR as _PLAYLIST_COVERS_DIR,
    CACHE_DIR as _CACHE_DIR,
)

# Lyrics-editor undo history lives in its own file so the (potentially
# multi-MB) blob never bloats config.json or the debounced config write.
# Same for the working session (unsaved work, resume data).

# In-flight radio favicon downloads (URL set) so repeated JS requests don't
# spawn duplicate background downloads.
_radio_favicon_lock = threading.Lock()
_radio_favicon_downloading: set = set()
# Favicon URLs whose download failed - skipped until cleared (weekly recache).
_radio_favicon_failed: set = set()

# Guards the one-time 71MB catalog parse so the background warm thread and a
# main-thread lookup never parse the file simultaneously.
_radio_catalog_lock = threading.Lock()

# Image magic-byte checks so a corrupt/non-image favicon isn't cached as valid.
_RADIO_IMAGE_MAGIC = (
    (b"\xff\xd8\xff", None),            # JPEG
    (b"\x89PNG\r\n\x1a\n", None),       # PNG
    (b"GIF8", None),                    # GIF
    (b"RIFF", b"WEBP"),                 # WebP (RIFF....WEBP)
    (b"\x00\x00\x01\x00", None),        # ICO
    (b"BM", None),                      # BMP
)


def _is_image_bytes(data: bytes) -> bool:
    if not data or len(data) < 12:
        return False
    for magic, second in _RADIO_IMAGE_MAGIC:
        if data.startswith(magic):
            if second is None:
                return True
            if len(data) >= 12 and data[8:12] == second:
                return True
    return False


# ── Path / URL hardening ──
# The webview renderer is untrusted: any XSS can call window.bridge slots.
# These helpers keep file-touching slots from being abused for arbitrary
# writes / traversal / SSRF while leaving the legitimate lyric-export and
# cover-download flows untouched.

# Extensions the editor legitimately writes via save_file_to_path /
# rename_file (mirrors EXT_MAP in export.js).
_LYRIC_EXPORT_EXTS = {
    'lrc', 'srt', 'vtt', 'ttml', 'srv1', 'srv2', 'srv3',
    'json', 'lyricsfile', 'txt',
}

# The lyric-export slots only ever write sidecar files next to audio, so the
# target directory must actually contain an audio file. This keeps saves next
# to music working while blocking writes to ~/.config, /tmp, home, etc.
_AUDIO_EXTS = {
    'mp3', 'flac', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'wma',
    'ape', 'aiff', 'aif', 'mka', 'mp2', 'mp4', 'webm', 'wv', 'dsf', 'dff',
}

# Cover fetch is only meaningful over http(s) to public hosts.
_PRIVATE_IP_BLOCKS = (
    '10.', '127.', '169.254.', '172.16.', '172.17.', '172.18.', '172.19.',
    '172.20.', '172.21.', '172.22.', '172.23.', '172.24.', '172.25.',
    '172.26.', '172.27.', '172.28.', '172.29.', '172.30.', '172.31.',
    '192.168.',
)


def _safe_export_path(filepath: str) -> Path | None:
    """Validate a path for the lyric-export slots. Returns the resolved Path
    or None. Rejects traversal outside the given path, hidden files, any
    extension the editor never legitimately writes, and any directory that
    doesn't contain an audio file (sidecar lyrics live next to audio)."""
    try:
        p = Path(filepath).resolve()
    except Exception:
        return None
    if not p.parent.exists() or not p.parent.is_dir():
        return None
    if p.name.startswith('.'):
        return None
    if p.suffix.lower().lstrip('.') not in _LYRIC_EXPORT_EXTS:
        return None
    try:
        if not any(entry.suffix.lower().lstrip('.') in _AUDIO_EXTS for entry in p.parent.iterdir()):
            return None
    except Exception:
        return None
    return p


def _safe_debug_filename(name: str) -> str | None:
    """A plain filename for save_debug_file (no directories/traversal)."""
    base = Path(str(name)).name
    if not base or base in ('.', '..') or base.startswith('.'):
        return None
    if '/' in base or '\\' in base:
        return None
    return base


def _safe_cover_url(url: str) -> bool:
    """Reject non-http(s) schemes and private/loopback hosts (SSRF guard).
    A port is only valid when a hostname is present."""
    try:
        from urllib.parse import urlparse
        u = urlparse(url)
    except Exception:
        return False
    if u.scheme not in ('http', 'https'):
        return False
    host = (u.hostname or '').lower()
    if not host:
        return False
    # Reject dotted-quad and bare private ranges, plus localhost forms.
    if host in ('localhost', 'localhost.localdomain'):
        return False
    if host == '0.0.0.0' or host.startswith('::'):
        return False
    # Numeric IPv4 checks.
    if host.count('.') == 3 and all(c.isdigit() or c == '.' for c in host):
        return not host.startswith(_PRIVATE_IP_BLOCKS)
    return True

# Mirrors src/ui/radio-browser.ts _COUNTRY_NORMALIZE so the cached server-side
# search matches the client-side country filter dropdown.
_RADIO_COUNTRY_NORMALIZE = {
    'united states of america': 'United States',
    'usa': 'United States', 'us': 'United States', 'u.s.a.': 'United States', 'u.s.': 'United States',
    'uk': 'United Kingdom', 'great britain': 'United Kingdom', 'gb': 'United Kingdom',
    'england': 'United Kingdom', 'scotland': 'United Kingdom', 'wales': 'United Kingdom',
    'northern ireland': 'United Kingdom',
    'south korea': 'Korea, Republic of', 'republic of korea': 'Korea, Republic of',
    'russia': 'Russian Federation', 'czech republic': 'Czechia',
    'iran': 'Iran, Islamic Republic of', 'syria': 'Syrian Arab Republic',
    'moldova': 'Moldova, Republic of', 'vietnam': 'Viet Nam',
    'laos': "Lao People's Democratic Republic", 'north korea': "Korea, Democratic People's Republic of",
    'taiwan': 'Taiwan, Province of China', 'palestine': 'Palestine, State of',
    'brunei': 'Brunei Darussalam', 'curacao': 'Curaçao', 'réunion': 'Reunion', 'türkiye': 'Turkey',
}


def _norm_country(raw: str) -> str:
    trimmed = (raw or "").strip()
    return _RADIO_COUNTRY_NORMALIZE.get(trimmed.lower(), trimmed)

# Extra packages to install alongside torch
# Version-locked to the exact set known to work together (verified on
# Python 3.12). Exact pins keep the on-demand Auto-Time install reproducible so it
# never needs a compiler or a lucky dependency resolution.
_AUTO_TIME_DEPS = [
    "demucs==4.1.0",
    "dora-search==0.1.12",
    "julius==0.2.8",
    "lameenc==1.8.4",
    "openunmix==1.3.0",
    "einops==0.8.2",
    # audio-separator runtime deps (installed separately with --no-deps,
    # so these must be listed explicitly)
    "ml_collections==1.1.0",
    "diffq==0.2.4",
    "resampy==0.4.3",
    "rotary-embedding-torch==0.6.5",
    "samplerate==0.1.0",
    # audio-separator 0.44.5 ALSO requires librosa, scipy, soundfile, pydub,
    # pyyaml, requests, six, tqdm, numpy>=2 (see its requires_dist). These are
    # pinned to the mutually-compatible set verified together on Python 3.12
    # (numpy 2.x + soxr 1.x — older soxr 0.3.x breaks the numpy 2 ABI).
    "librosa==0.11.0",
    "numba==0.66.0",
    "llvmlite==0.48.0",
    "scipy==1.18.0",
    "numpy==2.4.6",
    "soundfile==0.14.0",
    "audioread==3.1.0",
    "soxr==1.1.0",
    "lazy-loader==0.5",
    "msgpack==1.2.1",
    "pooch==1.9.0",
    "pydub==0.25.1",
    "pyyaml==6.0.3",
    "requests==2.34.2",
    "six==1.17.0",
    "tqdm==4.70.0",
    # audio_separator.separator imports onnxruntime at module load (for its
    # onnx/MDX models) even when running the torch-based bs_roformer; the CPU
    # build is all that's needed for that import.
    "onnxruntime==1.28.0",
]

# These must be installed separately with --no-deps to avoid pip pulling
# CUDA torch from PyPI over our ROCm torch, or causing transformers conflicts.
_NO_DEPS_DEPS = [
    "nemo-toolkit[asr]==2.5.0",
    "qwen-asr==0.0.6",
    "audio-separator==0.44.5",
]

# nemo's runtime dependencies — installed separately because nemo itself
# is installed with --no-deps to avoid its transformers~=4.53.0 pin.
_NEMO_RUNTIME_DEPS = [
    # NeMo ASR runtime deps (installed separately because nemo itself
    # is installed with --no-deps to avoid its transformers~=4.53.0 pin)
    "lightning==2.4.0",
    "wrapt==2.3.0",
    "onnx==1.22.0",
    "lhotse==1.33.0",
    "sentencepiece==0.2.2",
    "editdistance==0.8.1",
    "jiwer==4.0.0",
    "kaldi-python-io==1.2.2",
    "marshmallow==4.3.0",
    "optuna==4.9.0",
    "pyannote.core==6.0.1",
    "pyannote.metrics==4.1",
    "texterrors==1.1.8",
    "whisper_normalizer==0.1.15",
    "braceexpand==0.1.7",
    "num2words==0.5.14",
    "webdataset==1.0.2",
    "datasets==5.0.1",
    "mediapy==1.2.7",
    "matplotlib==3.11.1",
    "inflect==7.5.0",
    "sacremoses==0.1.1",
    "pyloudnorm==0.2.0",
    "peft==0.20.0",
    # Other nemo runtime deps
    "scikit-learn==1.9.0",
    "ruamel.yaml==0.19.1",
    "wget==3.2",
    "python-dateutil==2.9.0.post0",
    "numba==0.66.0",
    "tensorboard==2.21.0",
    "text-unidecode==1.3",
    # nemo's config/import chain (hydra + omegaconf) and remaining asr deps.
    "hydra-core==1.3.2",
    "omegaconf==2.3.0",
    "antlr4-python3-runtime==4.9.3",
    "protobuf==7.35.1",
    "packaging==24.2",
    "tabulate==0.10.0",
    "torchmetrics==1.9.0",
    "pandas==3.0.5",
    "sox==1.5.0",
    "jinja2==3.1.6",
    "markupsafe==3.0.3",
    "intervaltree==3.2.1",
    "typeguard==4.6.0",
]

# qwen-asr's runtime dependencies — installed separately because qwen-asr
# itself is installed with --no-deps to avoid transformers version conflicts.
_QWEN_RUNTIME_DEPS = [
    "nagisa==0.2.11",
]


def _vram_guard_message(backend, model_key):
    """Human-readable refusal if model_key exceeds this GPU's VRAM, else None.

    Defense in depth for the frontend pre-flight: fails the run instantly
    (before any subprocess spawns) instead of OOM-ing minutes in with a raw
    torch traceback. CPU-forced setups skip the check entirely.
    """
    try:
        device = backend._get_device() if hasattr(backend, "_get_device") else "auto"
        if device == "cpu":
            return None
        ok, need_mb, have_mb = check_vram_for_model(model_key)
    except Exception:
        return None
    if ok:
        return None
    label = ASR_MODELS.get(model_key, {}).get("label", model_key)
    return (
        f"{label} needs about {need_mb / 1024:.1f} GB of VRAM but your GPU "
        f"has {have_mb / 1024:.1f} GB, so it would fail mid-transcription. "
        f"Pick a smaller model - Parakeet 0.6B works well on this card."
    )


class _Worker(QThread):
    """Background thread for Auto-Time operations so the UI stays responsive."""

    result_ready = pyqtSignal(str)
    progress = pyqtSignal(str)
    error = pyqtSignal(str)
    heartbeat = pyqtSignal(str)       # periodic "still alive" ping

    def __init__(self, fn, label="Processing", *args, **kwargs):
        super().__init__()
        self._fn = fn
        self._label = label
        self._args = args
        self._kwargs = kwargs
        self._last_heartbeat = 0.0
        self.cancel_event = threading.Event()

    def run(self):
        _tid = threading.current_thread().name
        print(f"[DBG Worker] {_tid} run() START fn={self._fn.__name__} cancel_event={self.cancel_event.is_set()}", flush=True)
        try:
            self._last_heartbeat = time.time()
            result = self._fn(*self._args, **self._kwargs)
            print(f"[DBG Worker] {_tid} fn returned, cancel_event={self.cancel_event.is_set()}", flush=True)
            if not self.cancel_event.is_set():
                self.result_ready.emit(json.dumps(result))
            else:
                print(f"[DBG Worker] {_tid} fn returned but cancel_event set — skipping result_ready", flush=True)
        except Exception as e:
            print(f"[DBG Worker] {_tid} fn EXCEPTION: {e} cancel_event={self.cancel_event.is_set()}", flush=True)
            if not self.cancel_event.is_set():
                logger.exception("Auto-Time worker failed")
                self.error.emit(str(e))
        print(f"[DBG Worker] {_tid} run() END", flush=True)

    def maybe_heartbeat(self):
        """Emit a heartbeat if enough time has passed (called periodically from main thread)."""
        now = time.time()
        if now - self._last_heartbeat >= 30:
            self._last_heartbeat = now
            self.heartbeat.emit(self._label)


def _bundled_wheels_dir() -> Path | None:
    """Locate vendored prebuilt wheels bundled by build_appimage.sh.

    diffq (Auto-Time quantizer) ships no binary wheel on PyPI, so installing
    it from source needs a C compiler most user machines don't have. The
    build pre-builds the cp312 wheel with the same python-standalone
    interpreter as the Auto-Time venv and drops it in $APPDIR/usr/share/aria-wheels.
    In dev, packaging/prebuilt-wheels/ is used when present. Returns None if
    no wheels are available (pip falls back to PyPI-only behavior).
    """
    candidates = []
    appdir = os.environ.get("APPDIR")
    if appdir:
        candidates.append(Path(appdir) / "usr" / "share" / "aria-wheels")
    try:
        candidates.append(
            Path(sys.executable).resolve().parent.parent / "share" / "aria-wheels"
        )
    except Exception:
        pass
    candidates.append(
        Path(__file__).resolve().parent.parent / "packaging" / "prebuilt-wheels"
    )
    for cand in candidates:
        try:
            if cand.is_dir() and any(cand.glob("*.whl")):
                return cand
        except OSError:
            continue
    return None


class _InstallWorker(QThread):
    """Background thread for pip install with progress output."""

    progress = pyqtSignal(str)
    finished = pyqtSignal(bool, str)  # (success, message)
    dbg_output = pyqtSignal(str)      # all pip output lines

    def __init__(self, torch_pkgs, auto_time_pkgs, index_url=None, force_reinstall=False):
        super().__init__()
        self._torch_pkgs = torch_pkgs
        self._auto_time_pkgs = auto_time_pkgs
        self._index_url = index_url
        self._force_reinstall = force_reinstall

    def _run_pip(self, cmd, label):
        """Run a pip command, emit progress/debug lines. Returns exit code."""
        cmd_str = " ".join(cmd)
        print(f"[DBG Install] {label}: {cmd_str}", flush=True)
        self.dbg_output.emit(f"[CMD] {cmd_str}")

        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )
        output_lines = []
        for line in proc.stdout:
            line = line.rstrip()
            output_lines.append(line)
            self.dbg_output.emit(f"[pip-{label}] {line}")
            if line and any(kw in line.lower() for kw in
                           ["downloading", "installing", "installed", "successfully",
                            "collecting", "error", "requirement"]):
                self.progress.emit(line[:120])
        proc.wait()
        print(f"[DBG Install] {label} exit code: {proc.returncode}", flush=True)
        self.dbg_output.emit(f"[DONE] {label} exit code {proc.returncode}")
        return proc.returncode, output_lines

    def _pct(self, n: int) -> None:
        """Emit a weighted overall progress marker. The frontend parses
        "[PCT]NN" to move the install progress bar; plain text messages (pip
        output, step names) keep driving the status label."""
        self.progress.emit(f"[PCT]{n}")

    def run(self):
        try:
            # Target Python for pip: in dev this is the running interpreter
            # (project venv, unchanged); in packaged builds it's the per-user
            # on-demand Auto-Time venv, created on first use.
            py = ensure_auto_time_venv()

            # ── Step 1: Install torch/torchaudio from GPU index ONLY ──
            # No --extra-index-url so pip can't fall back to CUDA from PyPI.
            # --no-cache-dir avoids hash mismatch when switching GPU variants
            # (pip caches CPU torch from requirements.txt, then finds wrong
            # hash when downloading ROCm torch from a different index).
            torch_cmd = [py, "-m", "pip", "install", "--upgrade",
                         "--no-cache-dir"]
            if self._force_reinstall:
                torch_cmd += ["--force-reinstall"]
            torch_cmd += self._torch_pkgs
            if self._index_url:
                torch_cmd += ["--index-url", self._index_url]

            self._pct(2)
            self.progress.emit("Installing PyTorch...")
            rc1, _ = self._run_pip(torch_cmd, "torch")
            if rc1 != 0:
                self.finished.emit(False, f"PyTorch install failed (exit code {rc1})")
                return

            # ── Step 2: Install Auto-Time deps from PyPI ──
            # Does NOT include nemo-toolkit (it's in _NO_DEPS_DEPS, installed in Step 2b
            # with --no-deps to avoid its transformers~=4.53.0 pin). constraints.txt is
            # intentionally empty — Steps 2c-2f handle version upgrades individually.
            constraints = Path(__file__).parent.parent / "constraints.txt"
            auto_time_cmd = [py, "-m", "pip", "install", "--upgrade"]
            if constraints.exists():
                auto_time_cmd += ["--constraint", str(constraints)]
            auto_time_cmd += self._auto_time_pkgs

            # Prefer vendored prebuilt wheels (e.g. diffq is sdist-only on
            # PyPI; --prefer-binary makes pip take the local wheel instead of
            # compiling its C extension, which needs a compiler users don't
            # have).
            wheels_dir = _bundled_wheels_dir()
            if wheels_dir is not None:
                auto_time_cmd += ["--find-links", str(wheels_dir), "--prefer-binary"]
                self.progress.emit(f"Using vendored wheels from {wheels_dir}")

            self._pct(47)
            self.progress.emit("Installing Auto-Time packages...")
            rc2, auto_time_output = self._run_pip(auto_time_cmd, "auto-time-deps")
            if rc2 != 0:
                error_lines = [l for l in auto_time_output if l and ("error" in l.lower() or "could not" in l.lower())]
                detail = error_lines[-1] if error_lines else f"exit code {rc2}"
                joined = "\n".join(auto_time_output)
                if "Preparing metadata" in joined or "Building wheel for" in joined:
                    detail += (
                        " (a package had to compile from source and no usable "
                        "C compiler was found — rebuild with updated "
                        "vendored wheels in packaging/prebuilt-wheels)"
                    )
                self.finished.emit(False, f"Auto-Time packages install failed ({detail})")
                return

            # ── Step 2b: Install packages that need --no-deps ──
            # nemo-toolkit: avoids its transformers~=4.53.0 pin which blocks qwen-asr
            # qwen-asr: avoids transformers version clash with nemo-toolkit
            # audio-separator: avoids pulling CUDA torch from PyPI over ROCm torch
            self._pct(57)
            for pkg in _NO_DEPS_DEPS:
                nodeps_cmd = [py, "-m", "pip", "install", "--no-deps", pkg]
                self.progress.emit(f"Installing {pkg} (no-deps)...")
                rc_nodeps, _ = self._run_pip(nodeps_cmd, pkg)
                if rc_nodeps != 0:
                    self.progress.emit(f"Warning: {pkg} install failed (non-fatal)")

            # ── Step 2g: Install nemo's runtime dependencies ──
            # nemo is installed --no-deps so it doesn't pull transformers~=4.53.0
            # or downgrade numpy/protobuf/ml_dtypes. Install its actual runtime
            # deps here — these are already mostly satisfied by other Auto-Time deps,
            # but this ensures nothing is missing.
            self._pct(67)
            self.progress.emit("Installing nemo runtime dependencies...")
            nemo_deps_cmd = [py, "-m", "pip", "install", "--upgrade"] + _NEMO_RUNTIME_DEPS
            rc_nemo_deps, _ = self._run_pip(nemo_deps_cmd, "nemo-deps")
            if rc_nemo_deps != 0:
                self.progress.emit("Warning: some nemo dependencies failed (non-fatal)")

            # ── Step 2h: Install transformers>=4.54,<5 for qwen-asr ──
            # qwen-asr 0.0.6 requires TransformersKwargs from transformers.utils.generic,
            # which was added in transformers 4.54. Must stay <5 because v5 changed
            # check_model_inputs() signature which breaks qwen-asr's model code.
            # nemo is installed --no-deps so it can't conflict.
            self._pct(75)
            transformers_cmd = [py, "-m", "pip", "install", "transformers>=4.54,<5"]
            self.progress.emit("Upgrading transformers for qwen-asr compatibility...")
            rc_tf, _ = self._run_pip(transformers_cmd, "transformers")
            if rc_tf != 0:
                self.progress.emit("Warning: transformers upgrade failed (non-fatal)")

            # ── Step 2i: Install qwen-asr runtime dependencies ──
            # qwen-asr is installed --no-deps to avoid transformers conflicts.
            # Install its actual runtime deps here (nagisa for forced aligner).
            if _QWEN_RUNTIME_DEPS:
                self._pct(78)
                self.progress.emit("Installing qwen-asr runtime dependencies...")
                qwen_deps_cmd = [py, "-m", "pip", "install", "--upgrade"] + _QWEN_RUNTIME_DEPS
                rc_qd, _ = self._run_pip(qwen_deps_cmd, "qwen-deps")
                if rc_qd != 0:
                    self.progress.emit("Warning: some qwen-asr dependencies failed (non-fatal)")

            # ── Step 2c: Upgrade beartype for type hint compatibility ──
            # audio-separator pins beartype<0.19.0 but needs 0.20+ at runtime
            # for PEP 604 union type hints (X | Y) in bs_roformer. V5 proves
            # beartype 0.22.9 works fine with audio-separator 0.44.2.
            self._pct(80)
            beartype_cmd = [py, "-m", "pip", "install", "beartype>=0.20"]
            self.progress.emit("Upgrading beartype for compatibility...")
            rc_bt, _ = self._run_pip(beartype_cmd, "beartype")
            if rc_bt != 0:
                self.progress.emit("Warning: beartype upgrade failed (non-fatal)")

            # ── Step 2d: Fix numpy version ──
            # nemo-toolkit pins numpy<2 (1.26.4) but scipy 1.17+ requires
            # numpy 2.x (for numpy.char etc.). Force numpy 2.x back.
            self._pct(82)
            numpy_cmd = [py, "-m", "pip", "install", "numpy>=2.0"]
            self.progress.emit("Fixing numpy version...")
            rc_np, _ = self._run_pip(numpy_cmd, "numpy-fix")
            if rc_np != 0:
                self.progress.emit("Warning: numpy fix failed (non-fatal)")

            # ── Step 2e: Fix protobuf version ──
            # nemo-toolkit pins protobuf~=5.29.5 but onnx 1.19+ was compiled
            # with gencode 6.31.1 and needs protobuf >= 6. Force upgrade.
            self._pct(84)
            protobuf_cmd = [py, "-m", "pip", "install", "protobuf>=6.0"]
            self.progress.emit("Fixing protobuf version...")
            rc_pb, _ = self._run_pip(protobuf_cmd, "protobuf-fix")
            if rc_pb != 0:
                self.progress.emit("Warning: protobuf fix failed (non-fatal)")

            # ── Step 2f: Fix ml_dtypes version ──
            # nemo-toolkit pins ml_dtypes<0.5 but onnx-weekly needs >=0.5.4
            # (for float4_e2m1fn etc.). Force upgrade.
            self._pct(86)
            mldtypes_cmd = [py, "-m", "pip", "install", "ml_dtypes>=0.5.4"]
            self.progress.emit("Fixing ml_dtypes version...")
            rc_ml, _ = self._run_pip(mldtypes_cmd, "ml_dtypes-fix")
            if rc_ml != 0:
                self.progress.emit("Warning: ml_dtypes fix failed (non-fatal)")

            # ── Step 2g: Install ONNX Runtime with GPU support (NVIDIA only) ──
            # audio-separator uses ONNX Runtime for post-processing. The GPU package
            # (onnxruntime-gpu) is CUDA-only and requires libcudart.so — only safe on
            # NVIDIA systems. On AMD/ROCm, the CPU onnxruntime from requirements.txt
            # handles ONNX processing fine (torch does the heavy model lifting via ROCm).
            is_cpu_setup = not self._index_url or 'cpu' in self._index_url
            if not is_cpu_setup:
                from app.gpu_detect import detect_gpu
                gpu_info = detect_gpu()
                is_nvidia = gpu_info.get("vendor") == "nvidia" if gpu_info else False
                if is_nvidia:
                    self._pct(88)
                    self.progress.emit("Installing ONNX Runtime (GPU)...")
                    onnx_cmd = [py, "-m", "pip", "install", "--upgrade",
                                "onnxruntime-gpu>=1.16"]
                    rc_onnx, _ = self._run_pip(onnx_cmd, "onnx-gpu")
                    if rc_onnx != 0:
                        self.progress.emit("Warning: ONNX GPU install failed, falling back to CPU (non-fatal)")
                        self._run_pip([py, "-m", "pip", "install", "--upgrade",
                                       "onnxruntime>=1.16"], "onnx-cpu")

            # ── Step 3: Force-reinstall torch/torchaudio from the correct index ──
            # Step 2's resolver may have overridden our GPU/CPU torch with CUDA torch
            # from PyPI. This step puts the correct variant back.
            # --no-deps avoids dependency resolution (which would re-pull CUDA torch).
            # Skip if the correct variant is already installed (avoids redundant 4.8GB
            # download and pip hash-mismatch errors).
            self._pct(90)
            if self._index_url:
                # Check if torch variant already matches what we need
                want_rocm = 'rocm' in self._index_url
                want_cpu = 'cpu' in self._index_url
                variant_check_cmd = [py, "-c",
                    "import torch; "
                    "h = getattr(torch.version, 'hip', None); "
                    "c = torch.cuda.is_available(); "
                    "v = torch.__version__; "
                    "print(f'torch={v} hip={h} cuda={c}')"]
                rc_v2, v2_out = self._run_pip(variant_check_cmd, "variant-check")
                variant_ok = False
                if v2_out:
                    # Take the last line that matches our expected format (skip warnings)
                    line = ''
                    for l in reversed(v2_out):
                        if 'torch=' in l:
                            line = l
                            break
                    if not line:
                        line = v2_out[-1] if v2_out else ''
                    self.dbg_output.emit(f"[VARIANT] {line}")
                    print(f"[DBG Install] Variant check: {line}", flush=True)
                    if want_rocm:
                        # ROCm installed if hip is a version string (not None)
                        variant_ok = 'hip=' in line and 'hip=None' not in line and 'hip=False' not in line
                    elif want_cpu:
                        variant_ok = 'hip=None' in line or 'hip=False' in line
                    elif 'cu' in self._index_url:
                        variant_ok = 'cuda=True' in line

                if variant_ok:
                    self.progress.emit("PyTorch variant already correct, skipping reinstall")
                    self.dbg_output.emit("[SKIP] Step 3: torch variant already matches")
                    print("[DBG Install] Step 3: torch variant OK, skipping", flush=True)
                else:
                    fix_cmd = [py, "-m", "pip", "install",
                               "--force-reinstall", "--no-deps", "--no-cache-dir",
                               "--index-url", self._index_url] + self._torch_pkgs

                    self.progress.emit("Fixing PyTorch variant...")
                    rc3, fix_output = self._run_pip(fix_cmd, "torch-fix")
                    if rc3 != 0:
                        self.finished.emit(False, f"PyTorch variant fix failed (exit code {rc3})")
                        return

                # Check what torch actually got installed
                check_cmd = [py, "-c",
                             "import torch; v = torch.__version__; "
                             "c = torch.cuda.is_available(); "
                             "h = getattr(torch.version, 'hip', None); "
                             "print(f'torch {v}, cuda={c}, hip={h}')"]
                rc_check, check_output = self._run_pip(check_cmd, "verify")
                if check_output:
                    self.dbg_output.emit(f"[VERIFY] {check_output[0]}")
                    print(f"[DBG Install] {check_output[0]}", flush=True)

            # ── Step 4: Clean up orphaned CUDA packages on non-CUDA systems ──
            # During Step 2, pip's resolver may pull in CUDA torch from PyPI as a
            # transitive dependency, installing nvidia-* (2.7GB) and triton (937MB).
            # Step 3 replaces torch with ROCm/CPU but doesn't remove orphans.
            # On CUDA systems these packages are live deps — skip cleanup there.
            self._pct(95)
            try:
                verify_cmd = [py, "-c",
                              "import torch; "
                              "h = getattr(torch.version, 'hip', None); "
                              "c = torch.cuda.is_available(); "
                              "print('cuda' if c and not h else 'other')"]
                rc_v, v_out = self._run_pip(verify_cmd, "verify-cuda")
                is_cuda = v_out and any('cuda' in line for line in v_out)

                if not is_cuda:
                    self.progress.emit("Cleaning up orphaned CUDA packages...")
                    orphans = [
                        "triton",
                        "nvidia-cublas", "nvidia-cuda-cupti", "nvidia-cuda-nvrtc",
                        "nvidia-cuda-runtime", "nvidia-cudnn-cu13", "nvidia-cufft",
                        "nvidia-cufile", "nvidia-curand", "nvidia-cusolver",
                        "nvidia-cusparse", "nvidia-cusparselt-cu13", "nvidia-nccl-cu13",
                        "nvidia-nvjitlink", "nvidia-nvshmem-cu13", "nvidia-nvtx",
                    ]
                    uninstall_cmd = [py, "-m", "pip", "uninstall", "-y"] + orphans
                    rc_u, _ = self._run_pip(uninstall_cmd, "cleanup")
                    # pip can't remove phantoms (no dist-info metadata), so also
                    # delete the triton directory directly
                    try:
                        site_pkgs = Path(sysconfig.get_path("purelib"))
                        triton_dir = site_pkgs / "triton"
                        if triton_dir.is_dir():
                            shutil.rmtree(triton_dir)
                            self.dbg_output.emit("[CLEANUP] Removed phantom triton directory")
                            print("[DBG Install] Cleanup: removed phantom triton directory")
                    except Exception as e:
                        print(f"[DBG Install] triton rmtree failed (non-fatal): {e}", flush=True)
                    if rc_u == 0:
                        self.dbg_output.emit("[CLEANUP] Removed orphaned CUDA packages (~3.6GB freed)")
                        print("[DBG Install] Cleanup: removed orphaned nvidia/triton packages")
                    else:
                        self.dbg_output.emit("[CLEANUP] Some packages could not be removed (non-fatal)")
                else:
                    print("[DBG Install] CUDA torch detected — skipping nvidia/triton cleanup")
            except Exception as e:
                print(f"[DBG Install] Cleanup step failed (non-fatal): {e}", flush=True)

            self._pct(100)
            self.finished.emit(True, "Installation complete")
        except Exception as e:
            print(f"[DBG Install] Exception: {e}", flush=True)
            traceback.print_exc()
            self.finished.emit(False, str(e))


class _RuntimeInstallWorker(QThread):
    """Download + unpack the prebuilt Auto-Time runtime (HF-hosted tarball).

    Emits the same signals as _InstallWorker so the UI is unchanged. On a
    source-side failure (HF unreachable, manifest missing the variant) it sets
    should_fallback so the caller retries with the pip path.
    """

    progress = pyqtSignal(str)
    finished = pyqtSignal(bool, str)
    dbg_output = pyqtSignal(str)

    def __init__(self, variant):
        super().__init__()
        self._variant = variant
        self.should_fallback = False
        self.cancel_event = threading.Event()

    def _pct(self, done, total):
        self.progress.emit(f"[PCT]{int(done * 100 / total) if total else 0}")

    def _install(self, variant):
        from app import auto_time_runtime
        auto_time_runtime.install_runtime(
            variant,
            progress_cb=self._pct,
            status_cb=self.progress.emit,
            debug_cb=self.dbg_output.emit,
            cancel_check=self.cancel_event.is_set,
        )

    def run(self):
        from app import auto_time_runtime
        try:
            self.progress.emit("[PCT]1")
            self._install(self._variant)

            self.progress.emit("[PCT]99")
            info = auto_time_runtime.self_test()
            self.dbg_output.emit(f"[AT] self-test: {info}")

            if not info.get("imported"):
                self.finished.emit(False, "Auto-Time runtime failed to load: "
                                   f"{info.get('error', 'torch import failed')}")
                return

            usable = ((info.get("cuda") or info.get("xpu"))
                      and info.get("compute", True))
            if self._variant != "cpu" and not usable:
                # GPU runtime installed but the GPU is unusable here -> CPU.
                if info.get("compute") is False:
                    self.dbg_output.emit(
                        f"[AT] GPU compute failed: {info.get('compute_error', '')}")
                self.dbg_output.emit("[AT] GPU unusable after install; installing CPU runtime")
                self.progress.emit("GPU unavailable — installing CPU runtime…")
                self._install("cpu")

            self.progress.emit("[PCT]100")
            self.finished.emit(True, "Installation complete")
        except Exception as e:
            msg = str(e)
            self.dbg_output.emit(f"[AT] runtime install failed: {msg}")
            # Network / manifest / missing-variant are recoverable via pip.
            # Cancellation is not a failure and must not trigger a fallback.
            self.should_fallback = "cancel" not in msg.lower()
            self.finished.emit(False, f"Auto-Time runtime download failed: {msg}")


class AudiobookScanWorker(QThread):
    """Background scan thread for audiobook folders."""
    progress = pyqtSignal(str, str, int, int)  # book_name, status, current, total
    finished = pyqtSignal(int)  # count of books saved

    def __init__(self, folders: list[str], parent=None):
        super().__init__(parent)
        self._folders = folders
        self._stop = False

    def stop(self):
        self._stop = True

    def run(self):
        from app.audiobook_scanner import scan_audiobook_folder, save_audiobooks_to_db, purge_missing_audiobooks

        all_books = []
        total_folders = len(self._folders)
        for idx, folder in enumerate(self._folders):
            if self._stop:
                break
            self.progress.emit(folder, "scanning", idx + 1, total_folders)
            try:
                def _on_book(book):
                    """Called for each book as it finishes scanning."""
                    save_audiobooks_to_db([book])
                    all_books.append(book)
                    self.progress.emit(book.get("title", ""), "saved", len(all_books), len(all_books))

                books = scan_audiobook_folder(
                    folder,
                    progress_callback=lambda name, status, cur, tot: self.progress.emit(name, status, cur, tot),
                    on_book=_on_book,
                )
                # any books not yet saved via callback
                for book in books:
                    if book not in all_books:
                        save_audiobooks_to_db([book])
                        all_books.append(book)
            except Exception as e:
                print(f"[AudiobookScan] Failed to scan {folder}: {e}")

        if not self._stop:
            # Collect folder paths of all found books
            found_paths = {book["folder_path"] for book in all_books}
            # Purge audiobooks no longer found in any scanned folder
            purged = purge_missing_audiobooks(found_paths)
            if purged:
                print(f"[AudiobookScan] Purged {purged} audiobook(s) no longer found")

        if all_books:
            self.finished.emit(len(all_books))
            # Trigger book file conversions if enabled
            try:
                import json as _json
                _cfg = _CONFIG_FILE
                if _cfg.exists() and _json.loads(_cfg.read_text()).get("audiobook_convert_to_html", True):
                    from app.book_converter import start_background_conversion, get_html_path
                    from app.book_parser import list_book_files
                    from app.library import _connect
                    _conn = _connect()
                    for _b in all_books:
                        _row = _conn.execute("SELECT id FROM audiobooks WHERE folder_path = ?", (_b["folder_path"],)).fetchone()
                        if not _row:
                            continue
                        _book_id = _row[0]
                        if get_html_path(_book_id).exists():
                            continue
                        for _f in list_book_files(_b["folder_path"]):
                            start_background_conversion(_book_id, _f["path"], priority=False)
                    _conn.close()
            except Exception as _e:
                print(f"[AudiobookScan] Book conversion trigger failed: {_e}")
        else:
            self.finished.emit(0)


class ScanWorker(QThread):
    """Background scan thread. Walks the songs table, decides which songs
    need enhancement, and writes them into the enhancement_queue with a
    JSON list of missing fields.

    Runs the file-existence check + ffprobe probe in this thread so the
    UI stays responsive. Two modes:

      mode='intelligent' — only songs with at least one empty DB field
      mode='force'       — every song (force scan)
    """

    progress = pyqtSignal(int, int, str)   # current, total, status
    finished_with_stats = pyqtSignal(dict)  # {added, requeued, complete, missing, total}

    def __init__(self, job_id: str, mode: str = "intelligent",
                 check_bpm_key: bool = True, skip_absent: bool = True,
                 fetch_artist_images: bool = True,
                 scope: str = "full",
                 parent=None):
        super().__init__(parent)
        self._job_id = job_id
        self._mode = mode
        self._check_bpm_key = check_bpm_key
        self._skip_absent = skip_absent
        self._fetch_artist_images = fetch_artist_images
        self._scope = scope
        self._stop = False
        self._added = 0
        self._requeued = 0
        self._complete = 0
        self._missing = 0
        self._current = 0
        self._total = 0
        self._current_file = ""
        self._done = False

    def stop(self):
        self._stop = True

    def snapshot(self) -> dict:
        return {
            "job_id": self._job_id,
            "done": self._done,
            "current": self._current,
            "total": self._total,
            "added": self._added,
            "requeued": self._requeued,
            "complete": self._complete,
            "missing": self._missing,
            "current_file": self._current_file,
        }

    def run(self):
        import json as _json
        from app.metadata import add_to_queue

        try:
            conn = _connect_library()
            try:
                # Select only songs with at least one potentially-empty field
                # to avoid ffprobe-ing fully-tagged songs.
                #
                # The genre clause catches 0 or 1 entry:
                #   NULL / empty = truly missing
                #   NOT LIKE '%,%' = has text but no commas = 1 entry
                # Songs with 2+ genre entries (contain commas) are
                # excluded here. They still get selected if another
                # clause matches (e.g. missing year), and in that case
                # missing_metadata_fields handles the per-song decision.
                if self._mode == "force":
                    sql = "SELECT * FROM songs"
                elif self._mode == "filetags":
                    # File-tags-only mode: scan all songs (or just those missing tags)
                    sql = "SELECT * FROM songs"
                else:
                    clauses = [
                        "(artist IS NULL OR TRIM(artist) = '')",
                        "(album IS NULL OR TRIM(album) = '')",
                        "(genre IS NULL OR TRIM(genre) = '')",
                        "(year IS NULL OR year = 0)",
                        "(cover_art_path IS NULL OR TRIM(cover_art_path) = '' "
                        "OR cover_art_path = 'not-found')",
                    ]
                    if self._check_bpm_key:
                        clauses.append("(bpm IS NULL OR bpm = 0)")
                        clauses.append("(key_signature IS NULL OR TRIM(key_signature) = '')")
                    where = " OR ".join(clauses)
                    sql = f"SELECT * FROM songs WHERE {where}"
                if self._skip_absent:
                    absent_filter = " AND (metadata_absent IS NULL OR metadata_absent = 0)"
                    if "WHERE" in sql:
                        sql += absent_filter
                    else:
                        sql += f" WHERE {absent_filter[5:]}"  # strip leading ' AND '
                rows = conn.execute(sql).fetchall()
            finally:
                conn.close()
        except Exception as e:
            print(f"[ScanWorker] DB read failed: {e}")
            self._done = True
            self.finished_with_stats.emit(self.snapshot())
            return

        self._total = len(rows)
        print(f"[ScanWorker] mode={self._mode} total={self._total} skip_absent={self._skip_absent} bpm_key={self._check_bpm_key}")
        print(f"[ScanWorker] SQL: {sql[:200]}...")
        for i, row in enumerate(rows):
            if self._stop:
                break
            self._current = i + 1
            song_id = row["id"]
            file_path = row["file_path"]
            self._current_file = row["file_name"] or file_path
            self.progress.emit(self._current, self._total, self._current_file)

            try:
                # Verify file still exists
                if not file_path or not Path(file_path).is_file():
                    # Stale row — delete it and move on. (The periodic
                    # purge sweep also handles this, but we handle it
                    # inline so a missing file doesn't waste a queue slot.)
                    try:
                        c2 = _connect_library()
                        c2.execute("DELETE FROM lyrics WHERE song_id = ?", (song_id,))
                        c2.execute("DELETE FROM enhancement_queue WHERE song_id = ?", (song_id,))
                        c2.execute("DELETE FROM songs WHERE id = ?", (song_id,))
                        c2.commit()
                        c2.close()
                    except Exception:
                        pass
                    continue

                db_row = dict(row)
                # Import any file tags the DB is missing before checking
                # for remaining fields that need online lookup.
                from app.library import import_file_tags_to_db as _iftd
                remaining = _iftd(song_id, file_path, db_row,
                                  check_bpm_key=self._check_bpm_key,
                                  include_other_tags=True)

                if not remaining:
                    self._complete += 1
                    print(f"[ScanWorker] {i+1}/{self._total} COMPLETE: {row['file_name'] or file_path}")
                    continue

                # In file-tags-only mode, skip queueing for online lookup
                if self._mode == "filetags":
                    self._complete += 1
                    print(f"[ScanWorker] {i+1}/{self._total} FILETAGS-ONLY: {row['file_name'] or file_path}")
                    continue

                print(f"[ScanWorker] {i+1}/{self._total} QUEUING: {row['file_name'] or file_path} missing={remaining}")

                # Track fields that need local analysis (bpm/key) so the
                # worker can run librosa only on those rows.
                detect_features = bool(
                    self._check_bpm_key
                    and ("bpm" in remaining or "key_signature" in remaining)
                )

                # Was a queue row already present?
                from app.metadata import _connect as _mc
                c3 = _mc()
                try:
                    existing = c3.execute(
                        "SELECT status FROM enhancement_queue WHERE song_id = ?",
                        (song_id,),
                    ).fetchone()
                finally:
                    c3.close()

                if existing:
                    self._requeued += 1
                else:
                    self._added += 1
                self._missing += 1

                add_to_queue(song_id, detect_features=detect_features,
                             missing_fields=_json.dumps(remaining),
                             fetch_artist_images=self._fetch_artist_images,
                             scope=self._scope)
            except Exception as e:
                print(f"[ScanWorker] Error on song {song_id}: {e}")
                continue

        self._done = True
        self.finished_with_stats.emit(self.snapshot())


# ── BPM/Key Scan Worker ──────────────────────────────────────────

class _BpmKeyWorker(QThread):
    """Background worker: detect BPM and key for songs missing this data."""

    progress = pyqtSignal(int, int, str)
    finished_with_stats = pyqtSignal(dict)

    def __init__(self, job_id, parent=None):
        super().__init__(parent)
        self._job_id = job_id
        self._stop = False
        self._current = 0
        self._total = 0
        self._done = False
        self._analyzed = 0

    def stop(self):
        self._stop = True

    def snapshot(self):
        return {"job_id": self._job_id, "done": self._done,
                "current": self._current, "total": self._total,
                "analyzed": self._analyzed}

    def run(self):
        try:
            from app.library import detect_features_for_song
            conn = _connect_library()
            try:
                rows = conn.execute(
                    "SELECT id, file_path, file_name FROM songs "
                    "WHERE (bpm IS NULL OR bpm = 0 OR key_signature IS NULL OR TRIM(key_signature) = '') "
                    "AND file_path != ''"
                ).fetchall()
            finally:
                conn.close()

            self._total = len(rows)
            for i, row in enumerate(rows):
                if self._stop:
                    break
                self._current = i + 1
                file_path = row["file_path"]
                file_name = row["file_name"] or file_path
                self.progress.emit(self._current, self._total, file_name)

                try:
                    if not file_path or not Path(file_path).is_file():
                        continue
                    detect_features_for_song(row["id"], file_path)
                    self._analyzed += 1
                except Exception as e:
                    print(f"[BpmKeyWorker] Error on {file_path}: {e}")
                    continue
        except Exception as e:
            print(f"[BpmKeyWorker] Failed: {e}")

        self._done = True
        self.finished_with_stats.emit(self.snapshot())


# ── Artist Image Scan Worker ────────────────────────────────────

class _ArtistImageWorker(QThread):
    """Background worker: fetch artist images for all artists."""

    progress = pyqtSignal(int, int, str)
    finished_with_stats = pyqtSignal(dict)
    artist_image_updated = pyqtSignal(str, str)  # (artist, image_path)

    def __init__(self, job_id, parent=None):
        super().__init__(parent)
        self._job_id = job_id
        self._stop = False
        self._current = 0
        self._total = 0
        self._done = False
        self._fetched = 0

    def stop(self):
        self._stop = True

    def snapshot(self):
        return {"job_id": self._job_id, "done": self._done,
                "current": self._current, "total": self._total,
                "fetched": self._fetched}

    def run(self):
        try:
            from app.metadata import fetch_artist_data
            conn = _connect_library()
            try:
                rows = conn.execute(
                    "SELECT DISTINCT artist FROM songs WHERE artist != '' AND artist IS NOT NULL"
                ).fetchall()
            finally:
                conn.close()

            artists = [r["artist"] for r in rows]
            self._total = len(artists)
            for i, artist in enumerate(artists):
                if self._stop:
                    break
                self._current = i + 1
                self.progress.emit(self._current, self._total, artist)

                try:
                    data = fetch_artist_data(artist)
                    self._fetched += 1
                    if data and data.get("image_path"):
                        self.artist_image_updated.emit(artist, data["image_path"])
                except Exception as e:
                    print(f"[ArtistImageWorker] Error for {artist}: {e}")
                    continue
        except Exception as e:
            print(f"[ArtistImageWorker] Failed: {e}")

        self._done = True
        self.finished_with_stats.emit(self.snapshot())


# ── Genre Enrichment Worker ────────────────────────────────────

class _GenreEnrichmentWorker(EnhancementWorker):
    """Background worker: merge genre tags from files into the database.
    Uses the enhancement_queue table with purpose='genre' for crash-safe resume.
    Inherits _fetch_album_data from EnhancementWorker for per-album lookups."""

    progress = pyqtSignal(int, int, str)
    finished_with_stats = pyqtSignal(dict)

    def __init__(self, job_id, scope="all", parent=None):
        super().__init__(parent=parent)
        self._job_id = job_id
        self._scope = scope
        self._stop = False
        self._current = 0
        self._total = 0
        self._done = False
        self._updated = 0

    def stop(self):
        self._stop = True

    def snapshot(self):
        return {"job_id": self._job_id, "done": self._done,
                "current": self._current, "total": self._total,
                "added": self._updated, "complete": self._total - self._updated}

    def run(self):
        try:
            from app.library import merge_file_genres_to_db
            from app.metadata import (enhance_song_targeted, update_song_in_db,
                                      get_pending_by_purpose, mark_processing,
                                      mark_done, increment_attempt,
                                      _connect as _meta_connect, _clean_album_for_lookup)
            from collections import defaultdict

            # Query songs from the queue with purpose='genre'
            all_songs = get_pending_by_purpose("genre")

            if not all_songs:
                self._done = True
                self.finished_with_stats.emit(self.snapshot())
                return

            # Group songs by (artist, album) for per-album lookups
            album_groups = defaultdict(list)
            for song in all_songs:
                artist = song.get("artist", "") or ""
                album = song.get("album", "") or ""
                album_groups[(artist, album)].append(song)

            total_songs = len(all_songs)
            self._total = total_songs
            self._current = 0
            print(f"[GenreEnrichmentWorker] {total_songs} songs in {len(album_groups)} albums to process")

            # Process each album group
            for (artist, album), songs in album_groups.items():
                if self._stop:
                    break

                # Merge file tags for all songs in this album
                for song in songs:
                    file_path = song.get("file_path", "")
                    if not file_path or not Path(file_path).is_file():
                        continue
                    merge_file_genres_to_db(song["song_id"], file_path)

                # Fetch album data once for the entire group
                _, cleaned_album = _clean_album_for_lookup(artist, album)
                first_file = songs[0].get("file_path", "")
                # In 'all' mode, also search for other_tags; in 'smart' mode, only genre
                missing_fields = ["genre", "other_tags"] if self._scope == "all" else ["genre"]
                album_data = self._fetch_album_data(
                    artist, album, cleaned_album,
                    first_file, missing_fields,
                )

                # Apply album data to each song in the group
                for song in songs:
                    if self._stop:
                        break

                    song_id = song["song_id"]
                    mark_processing(song_id)
                    self._current += 1
                    file_path = song.get("file_path", "")
                    file_name = song.get("file_name") or file_path
                    self.progress.emit(self._current, total_songs, file_name)

                    if not file_path or not Path(file_path).is_file():
                        mark_done(song_id)
                        continue

                    try:
                        attempts = increment_attempt(song_id)
                        if attempts > 3:
                            from app.metadata import mark_skipped
                            mark_skipped(song_id)
                            continue

                        db_row = song
                        cached_mbid = album_data.get("mb_mbid") or ""
                        filled = enhance_song_targeted(
                            file_path, db_row,
                            missing_fields=missing_fields,
                            cached_mb_release=album_data.get("mb_release"),
                            cached_mb_mbid=cached_mbid,
                            cleaned_album=cleaned_album,
                        )
                        if filled.get("genre") or filled.get("other_tags"):
                            update_song_in_db(song_id, filled)
                            self._updated += 1
                        mark_done(song_id)
                    except Exception as e:
                        print(f"[GenreEnrichmentWorker] Error on {file_path}: {e}")
                        from app.metadata import mark_skipped
                        mark_skipped(song_id)
                        continue

            print(f"[GenreEnrichmentWorker] Batch complete: {self._updated}/{total_songs} songs enriched")

        except Exception as e:
            import traceback
            print(f"[GenreEnrichmentWorker] Failed: {e}\n{traceback.format_exc()}")

        self._done = True
        self.finished_with_stats.emit(self.snapshot())


def _connect_library():
    """Local helper that returns a SQLite connection with row factory,
    routed through the library module to share the same DB file."""
    from app.library import _connect
    return _connect()


THUMBNAIL_SVG = '<?xml version="1.0" encoding="utf-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="722" height="722" viewBox="0 0 1080 1080">\n  <desc>Created with Fabric.js 6.5.3</desc>\n  <g transform="matrix(6.4334 0 0 6.4334 540.6959 540.6959)">\n    <circle style="stroke: none; stroke-width: 1; stroke-dasharray: none; stroke-linecap: butt; stroke-dashoffset: 0; stroke-linejoin: miter; stroke-miterlimit: 4; fill: {BG_PANEL}; fill-rule: nonzero; opacity: 1;" cx="0" cy="0" r="75"/>\n  </g>\n  <g transform="matrix(1 0 0 1 540 540)">\n    <path style="stroke: {ACCENT}; stroke-width: 0.25; stroke-dasharray: none; stroke-linecap: butt; stroke-dashoffset: 0; stroke-linejoin: round; stroke-miterlimit: 4; fill: {ACCENT}; fill-rule: evenodd; opacity: 1;" transform=" translate(-509.9891, -509.9483)" d="M 7.770 509.744 C 7.770 786.768 232.341 1011.340 509.365 1011.340 C 786.389 1011.340 1010.960 786.768 1010.960 509.744 C 1010.960 232.721 786.389 8.149 509.365 8.149 C 232.341 8.149 7.770 232.721 7.770 509.744 Z  M 38.362 509.233 C 38.362 769.219 249.123 979.979 509.108 979.979 C 769.094 979.979 979.854 769.219 979.854 509.233 C 979.854 249.247 769.094 38.487 509.108 38.487 C 249.123 38.487 38.362 249.247 38.362 509.233 Z " stroke-linecap="round"/>\n    <path style="stroke: {ACCENT}; stroke-width: 0.25; stroke-dasharray: none; stroke-linecap: butt; stroke-dashoffset: 0; stroke-linejoin: round; stroke-miterlimit: 4; fill: {ACCENT}; fill-rule: evenodd; opacity: 1;" transform=" translate(-509.9891, -509.9483)" d="M 510.85 95.2 C 524.051 102.163 525.112 121.424 532.037 134.645 C 543.698 156.905 549.939 174.712 567.97 191.08 C 592.039 212.93 617.637 230.261 644.575 248.645 C 654.163 255.189 683.647 273.875 696.238 285.844 C 710.949 299.829 716.787 308.555 718.285 310.77 C 734.379 334.566 737.972 353.993 740.005 382.193 C 744.075 438.66 723.313 478.527 688.772 522.448 C 671.61 544.271 651.221 563.244 634.852 585.734 C 619.044 607.453 607.018 631.352 596.191 655.869 C 594.097 660.609 592.114 665.412 590.502 670.337 C 582.058 696.132 575 735.532 601.19 753.865 C 606.509 757.588 612.781 760.729 619.405 760.945 C 650.684 761.967 679.796 748.912 706.871 734.558 C 732.196 721.132 754.843 702.188 776.06 683.108 C 811.579 651.167 843.36 614.867 866.471 572.888 C 883.219 542.467 891.867 507.363 903.911 474.998 C 905.744 470.071 911.399 455.189 915.101 449.108 C 916.955 446.063 921.339 440.321 925.6 447.212 C 929.609 452.453 927.514 467.039 926.877 475.576 C 924.712 504.567 895.882 575.678 893.585 580.973 C 869.334 636.874 840.628 670.858 804.307 706.938 C 764.905 746.079 722.709 781.564 669.881 800.92 C 623.325 817.978 575.604 824.267 533.735 792.507 C 489.915 759.267 504.65 700.262 522.85 656.321 C 537.045 622.049 563.302 593.11 590.04 568.111 C 606.756 552.482 625.503 538.571 640.614 521.28 C 663.075 495.579 676.985 458.286 676.641 424.151 C 676.314 391.723 659.244 355.127 635.272 333.399 C 611.505 311.857 581.884 297.442 555.78 279.101 C 547.938 273.591 540.923 266.96 533.064 261.475 C 528.623 258.376 524.149 251.845 518.964 253.407 C 514.249 254.827 514.398 262.372 513.845 267.265 C 507.467 323.697 504.585 380.487 498.224 436.92 C 491.368 497.745 482.22 558.289 474.2 618.971 C 470.283 648.611 468.377 676.331 457.921 704.076 C 437.577 758.058 371.905 792.004 319.093 806.265 C 299.802 811.474 290.019 812.803 272.965 813.918 C 270.277 814.094 247.058 815.673 233.177 812.876 C 207.36 807.674 197.205 804.04 176.949 789.514 C 170.063 784.575 163.865 778.741 158.864 771.833 C 153.415 764.306 151.157 761.539 146.831 752.701 C 121.152 700.242 165.477 648.729 205.271 618.192 C 243.226 589.066 293.995 569.177 342.265 569.162 C 365.675 569.155 391.159 573.075 411.13 585.627 C 415.801 588.562 424.524 594.985 426.481 586.442 C 432.451 560.372 436.342 525.905 439.611 500.652 C 443.475 470.799 445.064 440.695 447.828 410.72 C 454 343.782 462.328 277.173 468.73 210.293 C 472.067 175.436 476.114 76.879 510.85 95.2 Z" stroke-linecap="round"/>\n  </g>\n</svg>'


class WebBridge(QObject):
    """
    Bridge between Python Auto-Time backend and the HTML/JS frontend.

    Exposed to JS as `window.bridge` via QWebChannel.
    All slot calls from JS are async — use callbacks.
    """

    # Signals (Python → JS)
    progress = pyqtSignal(str)       # Status text updates
    error = pyqtSignal(str)          # Error messages
    result_ready = pyqtSignal(str)   # JSON-encoded results
    debug_log = pyqtSignal(str)      # Raw debug/stderr output
    player_event = pyqtSignal(str, "QVariant")  # (event_name, payload_dict)
    lrclib_result = pyqtSignal(str, str)        # (query, json_results)
    lrclib_record_result = pyqtSignal(str, str) # (id, json_record)
    lrclib_publish_result = pyqtSignal(str, str) # (job_id, json_result)
    update_check_result = pyqtSignal(str)
    update_notes_result = pyqtSignal(str, str)
    update_progress = pyqtSignal(str, int, int)
    update_result = pyqtSignal(str, str)
    # Translation pipeline progress (JSON: {"phase": "download", ...} or
    # {"phase": "translate", "current": N, "total": M}).
    model_download_progress = pyqtSignal(str)
    model_download_done = pyqtSignal(str, str)  # (model_key, json_result)
    radio_stations_ready = pyqtSignal(str, str) # (fetch_id, json_results)
    favicon_cached = pyqtSignal(str, str)        # (url, local_path)
    radio_cache_done = pyqtSignal()              # background station cache refresh finished
    radio_warm_done = pyqtSignal()               # background catalog warm-parse finished
    # Emitted when the active playback mode changes. Payload: {"mode": "music"|"audiobook"|"radio"|"none"}
    # Used by the MPRIS service to attach/detach audio services for each kind.
    active_mode_changed = pyqtSignal(str)
    # Emitted when the JS frontend reports an in-app shuffle (one-shot reorder),
    # so the MPRIS service can flash the widget's shuffle button.
    shuffle_changed = pyqtSignal(bool)
    # Result of an Auto-Time dependency uninstall. Payload: JSON
    # {"status": "ok"|"error", "message": str}
    auto_time_uninstall_done = pyqtSignal(str)

    # ── Optical disc (CD/DVD/BD) ──
    # cd_state carries the same JSON returned by cd_status(). The phase-1
    # scaffold defines the progress/done/error/log signals now so frontend
    # modules can wire them before ripping/burning/restore land.
    cd_state = pyqtSignal(str)
    cd_progress = pyqtSignal(str, str)     # (job, json)
    cd_data_scan = pyqtSignal(str, str)    # (device, json)
    cd_data_covers = pyqtSignal(str, str)  # (device, {rel_path: cover_path})
    cd_done = pyqtSignal(str, str)         # (job, json)
    cd_error = pyqtSignal(str, str)        # (job, message)
    cd_log = pyqtSignal(str, str)          # (job, line)
    cd_restore_ready = pyqtSignal(str)     # (json)
    convert_progress = pyqtSignal(str, str)  # (job, json)
    convert_done = pyqtSignal(str, str)
    convert_error = pyqtSignal(str, str)
    convert_log = pyqtSignal(str, str)
    convert_conflicts = pyqtSignal(str)
    cd_metadata = pyqtSignal(str)          # MusicBrainz lookup result (json)
    cd_metadata_saved = pyqtSignal(str)    # local override cache result (json)
    cd_player_state = pyqtSignal(str)      # loading|playing|paused|stopped|ended
    cd_track_changed = pyqtSignal(str)     # current CD track (json)
    cd_position_changed = pyqtSignal(str)  # {"position_ms":...,"duration_ms":...}
    cd_volume_changed = pyqtSignal(float)
    cd_player_error = pyqtSignal(str)
    cd_media_info = pyqtSignal(str, str, str)  # (kind, device, json)
    app_backup_done = pyqtSignal(str, str)  # (job, json)

    def __init__(self, parent=None):
        super().__init__(parent)
        self._backend = AutoTimeBackend(
            device="auto",
            progress_callback=lambda msg, pct: self.progress.emit(msg),
        )
        self._worker = None
        self._install_worker = None
        self._scan_workers: dict[str, ScanWorker] = {}
        self._recently_cancelled = False
        self._last_check_setup_result = None
        self._audio_service: AudioService | None = None
        self._page_loaded = False
        self._pending_open_files: list[str] = []
        self._http_port: int = 0
        self._cd_lookup_lock = threading.Lock()
        self._cd_probe_lock = threading.Lock()
        self._cd_lookup_disc = ""
        self._cd_was_playing = False
        self._cd_rip_active = False
        self._cd_rip_cancel: threading.Event | None = None
        self._cd_backup_active = False
        self._cd_backup_cancel: threading.Event | None = None
        self._cd_burn_active = False
        self._cd_burn_continue: threading.Event | None = None
        self._cd_audio_burn_active = False
        self._cd_audio_burn_cancel: threading.Event | None = None
        self._cd_data_scan_lock = threading.Lock()
        self._cd_data_scan_active = False
        self._cd_data_scan_device = ""
        self._cd_data_scan_cancel: threading.Event | None = None
        self._cd_data_scan_thread: threading.Thread | None = None
        self._cd_restore_lock = threading.Lock()
        self._cd_restore_active = False
        self._cd_restore_cancel: threading.Event | None = None
        self._cd_restore_session: dict | None = None
        self._convert_active = False
        self._convert_cancel: threading.Event | None = None
        self._convert_conflict_event: threading.Event | None = None
        self._convert_conflict_actions: list[str] | None = None
        self._app_backup_active = False
        self._app_backup_state_lock = threading.Lock()
        self._pending_native_drops: list[str] = []
        self._update_cancel_lock = threading.Lock()
        self._update_cancels: dict[str, threading.Event] = {}

        # Config cache + debounced writer. JS calls save_config with partial
        # blobs (e.g. {volume: 0.5}); we merge into the cache and write
        # 300ms after the last change. The cache is the source of truth for
        # load_config so reads always see the freshest values.
        self._config_cache: dict = {}
        try:
            if _CONFIG_FILE.exists():
                self._config_cache = json.loads(
                    _CONFIG_FILE.read_text(encoding="utf-8")
                )
        except Exception as e:
            print(f"[Config] init load failed: {e}")
            self._config_cache = {}

        # Migrate any leftover editor history out of config.json into its own
        # file (once), so it never bloats config writes again.
        try:
            hist = self._config_cache.pop("history", None)
            if hist is not None and not _HISTORY_FILE.exists():
                _CONFIG_DIR.mkdir(parents=True, exist_ok=True)
                _HISTORY_FILE.write_text(json.dumps(hist), encoding="utf-8")
        except Exception as e:
            print(f"[Config] history migration failed: {e}")
        # Same for the editor working session (unsaved work / resume data).
        try:
            sess = self._config_cache.pop("session", None)
            if sess is not None and not _SESSION_FILE.exists():
                _CONFIG_DIR.mkdir(parents=True, exist_ok=True)
                _SESSION_FILE.write_text(json.dumps(sess), encoding="utf-8")
        except Exception as e:
            print(f"[Config] session migration failed: {e}")

        # Track whether the lyrics editor has unsaved work. Mirrors the dirty
        # flag JS keeps in S.dirty; kept here so the native close event can
        # guard against losing it (JS sets it via set_editor_dirty).
        self._editor_dirty = False
        try:
            if _SESSION_FILE.exists():
                _s = json.loads(_SESSION_FILE.read_text(encoding="utf-8"))
                self._editor_dirty = bool(isinstance(_s, dict) and _s.get("dirty"))
        except Exception:
            self._editor_dirty = False

        self._config_save_timer = QTimer(self)
        self._config_save_timer.setSingleShot(True)
        self._config_save_timer.setInterval(300)
        self._config_save_timer.timeout.connect(self._flush_config)
        # Config flush worker: json.dumps + atomic disk write run on a
        # background thread so a settings burst (e.g. volume wheel) never
        # freezes the Qt main thread - that freeze previously delayed mpv
        # position events and made the visualizer stutter on re-sync seeks.
        self._flush_cond = threading.Condition()
        self._flush_pending = None
        self._flush_stop = False
        self._flush_thread = threading.Thread(
            target=self._flush_worker, daemon=True, name="config-flusher"
        )
        self._flush_thread.start()

        # Move radio favorites out of config.json into their own SQLite store.
        try:
            if "radio_favorites" in self._config_cache:
                from app.radio_favorites import migrate_from_config
                migrate_from_config(self._config_cache.get("radio_favorites"))
                self._config_cache.pop("radio_favorites", None)
                self._config_save_timer.start()
        except Exception as e:
            print(f"[Config] radio favorites migration failed: {e}")

        # Move per-book reader/book-file state out of config.json as well.
        try:
            from app.audiobook_reader import legacy_keys, migrate_from_config as _migrate_reader
            _migrate_reader(self._config_cache)
            removed = legacy_keys(self._config_cache)
            for key in removed:
                self._config_cache.pop(key, None)
            if removed:
                self._config_save_timer.start()
        except Exception as e:
            print(f"[Config] audiobook reader migration failed: {e}")

        # Remove dead/stale keys left by retired features.
        try:
            stale = []
            for key in list(self._config_cache.keys()):
                if key.startswith("karaoke_"):
                    stale.append(key)
                elif key.startswith("audiobook_auto1_") or key.startswith("audiobook_auto2_"):
                    stale.append(key)
                elif key.startswith("audiobook_bookmark_"):
                    suffix = key[len("audiobook_bookmark_"):]
                    if suffix.isdigit():
                        stale.append(key)
                elif key in ("cd_edit_notice_hidden",):
                    stale.append(key)
            for key in stale:
                self._config_cache.pop(key, None)
            if stale:
                print(f"[Config] removed {len(stale)} retired keys")
                self._config_save_timer.start()
        except Exception as e:
            print(f"[Config] stale key cleanup failed: {e}")

    def attach_audio_service(self, service: AudioService) -> None:
        """Wire an AudioService to the JS-facing player_event signal."""
        self._audio_service = service
        service.position_changed.connect(self._on_player_position)
        service.state_changed.connect(self._on_player_state)
        service.track_loaded.connect(self._on_player_track_loaded)
        service.error_occurred.connect(self._on_player_error)
        service.repeat_mode_changed.connect(self._on_player_repeat_mode)
        service.repeat_target_changed.connect(self._on_player_repeat_target)
        service.volume_changed.connect(self._on_player_volume)
        service.sleep_triggered.connect(self._on_sleep_triggered)
        service.alarms_changed.connect(self._save_alarm_entries)
        # Load persisted sleep entries and (re)arm them
        try:
            service.load_sleep_entries(self._config_cache.get("sleep_entries", []))
        except Exception as e:
            print(f"[Bridge] load sleep entries failed: {e}")
        # Eagerly create the WakeService so wake alarms fire even if the UI
        # never opens the alarm panel.
        try:
            self._wake_service()
        except Exception as e:
            print(f"[Bridge] wake service init failed: {e}")
        # Apply crossfade settings from saved config
        cf = self._config_cache.get("crossfade_seconds", 0)
        if cf:
            service.set_crossfade_seconds(cf)
        # Apply EQ from saved config. Default OFF: a fresh install / an install
        # that never enabled the EQ must not start with it filtering audio.
        eq_gains = self._config_cache.get("eq_gains")
        eq_enabled = self._config_cache.get("eq_enabled", False)
        if eq_gains and isinstance(eq_gains, list) and len(eq_gains) == 10:
            service._eq_gains = eq_gains
            service._eq_enabled = eq_enabled

    def _on_player_position(self, ms: int) -> None:
        self.player_event.emit("position_changed", {"position_ms": int(ms)})

    def _on_player_volume(self, v: float) -> None:
        """Forward a volume change (e.g. from MPRIS) to the JS frontend so
        the app's volume slider stays in sync."""
        self.player_event.emit("volume_changed", {"volume": float(v)})
        try:
            linear = float(v) * float(v)
            if getattr(self, "_cd_svc", None):
                self._cd_svc.set_volume(linear)
            if getattr(self, "_audiobook_svc", None):
                self._audiobook_svc.set_volume(linear)
        except Exception:
            pass

    def _on_sleep_triggered(self, fade_seconds: float) -> None:
        """A sleep timer/alarm fade-out began. Radio and audiobooks use their
        own mpv instances, so fade + stop them here (music is faded internally
        by the AudioService)."""
        for name, svc in (("radio", getattr(self, '_radio_svc', None)),
                          ("audiobook", getattr(self, '_audiobook_svc', None))):
            if svc is None or not svc.is_active:
                continue
            self._fade_out_service(svc, fade_seconds)
            self.active_mode_changed.emit("none")

    def _fade_out_service(self, svc, fade_seconds: float) -> None:
        """Ramp a service's volume to 0 over fade_seconds then stop it."""
        fade_seconds = max(0.0, float(fade_seconds))
        if fade_seconds <= 0:
            try:
                svc.stop()
            except Exception:
                pass
            return
        try:
            start_vol = svc.get_volume() if hasattr(svc, 'get_volume') else 1.0
        except Exception:
            start_vol = 1.0
        steps = max(1, int(fade_seconds * 20))  # ~50ms per step
        step_ms = int(fade_seconds * 1000 / steps)
        timer = QTimer()
        timer.setInterval(max(10, step_ms))
        timer.setSingleShot(False)
        count = [0]

        def tick():
            count[0] += 1
            progress = min(1.0, count[0] / steps)
            vol = max(0.0, start_vol * (1.0 - progress))
            try:
                svc.set_volume(vol)
            except Exception:
                pass
            if progress >= 1.0:
                timer.stop()
                try:
                    svc.stop()
                except Exception:
                    pass

        timer.timeout.connect(tick)
        timer.start()
        # Keep a reference so the timer isn't garbage-collected mid-fade
        self._sleep_fade_timers = getattr(self, '_sleep_fade_timers', []) + [timer]

    def _fade_in_service(self, svc, target_volume: float, fade_seconds: float) -> None:
        """Ramp a service's volume from its current value up to target over
        fade_seconds. fade_seconds <= 0 sets the target immediately."""
        fade_seconds = max(0.0, float(fade_seconds or 0))
        target_volume = max(0.0, min(1.0, float(target_volume)))
        if fade_seconds <= 0:
            try:
                svc.set_volume(target_volume)
            except Exception:
                pass
            return
        try:
            start_vol = svc.get_volume() if hasattr(svc, 'get_volume') else 0.0
        except Exception:
            start_vol = 0.0
        steps = max(1, int(fade_seconds * 20))  # ~50ms per step
        step_ms = int(fade_seconds * 1000 / steps)
        timer = QTimer()
        timer.setInterval(max(10, step_ms))
        timer.setSingleShot(False)
        count = [0]

        def tick():
            count[0] += 1
            progress = min(1.0, count[0] / steps)
            vol = start_vol + (target_volume - start_vol) * progress
            try:
                svc.set_volume(vol)
            except Exception:
                pass
            if progress >= 1.0:
                timer.stop()

        timer.timeout.connect(tick)
        timer.start()
        self._sleep_fade_timers = getattr(self, '_sleep_fade_timers', []) + [timer]

    def _on_player_state(self, state: str) -> None:
        self.player_event.emit("state_changed", {"state": state})

    def _on_player_track_loaded(self, payload: dict) -> None:
        p = dict(payload)
        song = get_song_by_path(p.get("path", ""))
        if song:
            p["id"] = song.get("id")
            p["title"] = song.get("title") or p.get("title", "")
            p["artist"] = song.get("artist") or ""
            p["album"] = song.get("album") or ""
            cover = song.get("cover_art_path") or ""
            if cover and cover != "not-found" and cover != song.get("file_path", ""):
                p["cover_art_path"] = cover
        self.player_event.emit("track_loaded", p)

    def _on_player_error(self, msg: str) -> None:
        self.player_event.emit("error", {"message": msg})

    def _on_player_repeat_mode(self, mode: str) -> None:
        self.player_event.emit("repeat_mode_changed", {"mode": mode})

    def _on_player_repeat_target(self, target_id) -> None:
        self.player_event.emit("repeat_target_changed", {"target_id": target_id})

    def _on_player_command(self, command: str) -> None:
        """Handle MPRIS Next/Previous requests — forward to JS frontend."""
        self.player_event.emit("player_command", {"command": command})

    def _on_shuffle_command(self, enabled: bool) -> None:
        """Handle an MPRIS Shuffle request — forward to the JS queue so it
        reorders once (Aria's shuffle is a one-shot action, not a mode)."""
        self.player_event.emit("shuffle_command", {"enabled": bool(enabled)})

    @pyqtSlot()
    def notify_shuffle(self):
        """JS → Python: the user clicked Aria's in-app shuffle button.
        Reflect it to the MPRIS service so the widget flashes shuffle."""
        self.shuffle_changed.emit(True)

    @pyqtSlot(result=bool)
    def is_page_loaded(self):
        return self._page_loaded

    def queue_open_files(self, paths: list[str]) -> None:
        """Buffer external open requests until the frontend pulls them."""
        clean = [str(p) for p in (paths or []) if str(p or "")]
        if not clean:
            return
        self._pending_open_files.extend(clean)
        if self._page_loaded:
            self.player_event.emit("open_files_available", {})

    @pyqtSlot(result=str)
    def take_pending_open_files(self):
        """Return and clear buffered external paths as a JSON array."""
        paths = self._pending_open_files
        self._pending_open_files = []
        return json.dumps(paths)

    # ── Setup / GPU Detection ──

    @pyqtSlot(result=str)
    def check_setup(self):
        """Check if Auto-Time packages need installation. Returns JSON."""
        _t0 = time.time()
        _tid = threading.current_thread().name
        worker_alive = self._worker is not None and self._worker.isRunning()
        print(f"[DBG Setup] {_tid} check_setup entry  t={_t0:.3f}  worker_alive={worker_alive}  recently_cancelled={self._recently_cancelled}  has_cache={self._last_check_setup_result is not None}  worker_id={id(self._worker) if self._worker else None}", flush=True)

        # Always use cached result if available — check_torch_status() calls
        # torch.cuda.is_available() which OOMs after terminate() corrupted
        # ROCm state. The torch status never changes during process lifetime.
        if self._last_check_setup_result:
            print(f"[DBG Setup] {_tid} returning cached result (avoids torch access)", flush=True)
            return self._last_check_setup_result

        status = check_torch_status()
        gpu = status["gpu_info"]
        install_args = get_torch_install_args(gpu)

        # Actual download size for this machine's runtime artifact (shown on
        # the first-run setup screen). Read from constants, so no network call.
        from app.auto_time_runtime import RUNTIME_SIZES, human_size
        rt = runtime_variant(gpu)
        rt_size = RUNTIME_SIZES.get(rt)
        runtime_sizes = {k: (human_size(v) if v else "")
                         for k, v in RUNTIME_SIZES.items()}

        # Device info for UI display
        vendor_label = {
            "nvidia": "NVIDIA GPU",
            "amd": "AMD GPU",
            "intel": "Intel GPU",
            "none": "CPU only",
        }.get(gpu["vendor"], "Unknown GPU")

        if gpu["vendor"] == "nvidia":
            detail = f"{gpu['name']} (CUDA {gpu.get('cuda_version', '?')})"
        elif gpu["vendor"] == "amd":
            if gpu.get("is_igpu") and gpu.get("torch_variant") == "cpu":
                detail = f"{gpu['name']} (integrated — CPU mode)"
            else:
                detail = f"{gpu['name']} ({gpu['torch_variant']})"
        elif gpu["vendor"] == "intel":
            if gpu.get("torch_variant") == "xpu":
                detail = f"{gpu['name']} (experimental XPU)"
            else:
                detail = f"{gpu['name']} (integrated — CPU mode)"
        else:
            detail = "No GPU detected"

        # Detect Auto-Time backends
        auto_time_status = check_auto_time_backends()

        # All packages that will be installed
        all_pkgs = install_args["packages"] + _AUTO_TIME_DEPS

        result = {
            "installed": status["installed"],
            "matches_gpu": status["matches_gpu"],
            "variant": gpu["torch_variant"],
            "vendor": gpu["vendor"],
            "vendor_label": vendor_label,
            "gpu_name": detail,
            "vram_mb": gpu.get("vram_mb", 0),
            "index_url": install_args.get("index_url"),
            "packages": all_pkgs,
            "runtime_variant": rt,
            "runtime_size": rt_size,
            "runtime_size_label": human_size(rt_size),
            "runtime_sizes": runtime_sizes,
            "is_igpu": bool(gpu.get("is_igpu")),
            "message": status["message"],
            "demucs_device": gpu["torch_variant"],
            "auto_time_backends": auto_time_status["backends"],
            "available_backends": auto_time_status["available"],
            "missing_backends": auto_time_status["missing"],
            "any_backend_available": auto_time_status["any_available"],
            "separation_available": auto_time_status["sep_available"],
        }
        print(f"[DBG Setup] Result: {json.dumps(result, indent=2)}", flush=True)
        _result_json = json.dumps(result)
        self._last_check_setup_result = _result_json
        print(f"[DBG Setup] {_tid} check_setup EXIT  elapsed={time.time()-_t0:.3f}s  worker_alive={self._worker is not None and self._worker.isRunning()}", flush=True)
        return _result_json

    @pyqtSlot(str, bool, str, str, result=str)
    def get_auto_time_memory_plan(self, model_key, use_demucs, separator_type,
                                  demucs_model):
        """Return the memory plan for the current settings + Auto-Time selection.

        The UI uses this to warn before a run when the configured cap is below
        the estimated need. Payload matches auto_time_memory.memory_plan().
        """
        from app import auto_time_memory
        try:
            device = getattr(self._backend, "device", "cpu")
            vram_mb = 0
            if device != "cpu":
                try:
                    vram_mb = int((detect_gpu() or {}).get("vram_mb") or 0)
                except Exception:
                    pass
            return json.dumps(auto_time_memory.plan_for_run(
                model_key, bool(use_demucs), separator_type, demucs_model,
                device=device, vram_mb=vram_mb))
        except Exception as e:
            return json.dumps({"low": False, "error": str(e)})

    @pyqtSlot()
    def uninstall_auto_time_packages(self):
        """Uninstall the Auto-Time Auto-Time packages (torch + ASR/vocal deps) from the
        Auto-Time environment in a background thread. Emits auto_time_uninstall_done on completion."""
        threading.Thread(target=self._do_uninstall_auto_time, daemon=True).start()

    def _do_uninstall_auto_time(self):
        try:
            from app._binaries import auto_time_venv_dir, ensure_auto_time_venv
            if getattr(sys, "frozen", False):
                if not auto_time_venv_dir().is_dir():
                    self.auto_time_uninstall_done.emit(json.dumps({"status": "ok", "message": "Nothing to uninstall"}))
                    return
                # ensure_auto_time_venv repairs a dangling interpreter link (venv
                # python symlinks into the ephemeral AppImage mount) before
                # pip runs - a dead link must not read as "nothing installed".
                py = ensure_auto_time_venv()
            else:
                py = sys.executable
            pkgs = ["torch", "torchaudio", "torchvision", "nemo-toolkit", "qwen-asr",
                    "audio-separator", "demucs", "dora-search", "julius", "lameenc",
                    "openunmix", "einops", "ml_collections", "diffq", "resampy",
                    "rotary-embedding-torch", "samplerate"]
            r = subprocess.run(
                [py, "-m", "pip", "uninstall", "-y"] + pkgs,
                capture_output=True, text=True, timeout=180,
            )
            tail = (r.stdout or "")[-300:].strip()
            self.auto_time_uninstall_done.emit(json.dumps({
                "status": "ok" if r.returncode == 0 else "error",
                "message": tail or ("Exit code %d" % r.returncode),
            }))
        except Exception as e:
            self.auto_time_uninstall_done.emit(json.dumps({"status": "error", "message": str(e)}))

    @pyqtSlot(str)
    def install_packages(self, variant):
        """Install the Auto-Time runtime for the detected GPU.

        Primary path: download the prebuilt site-packages tarball for the GPU
        class (app/auto_time_runtime.py) — no pip resolution, so PyTorch index/version
        changes can never break it. If the runtime source is unavailable the
        worker sets should_fallback and _on_install_finished retries via pip.
        """
        print(f"[DBG Install] install_packages called with variant='{variant}'", flush=True)
        if self._install_worker and self._install_worker.isRunning():
            print("[DBG Install] worker already running, bailing")
            self.error.emit("Installation already in progress")
            return

        gpu = detect_gpu()
        rt = "cpu" if variant == "cpu" else runtime_variant(gpu)
        print(f"[DBG Install] runtime variant={rt} (gpu={gpu})", flush=True)

        self._requested_variant = variant
        self._install_worker = _RuntimeInstallWorker(rt)
        self._install_worker.progress.connect(self.progress.emit)
        self._install_worker.dbg_output.connect(self.debug_log.emit)
        self._install_worker.finished.connect(self._on_install_finished)
        self._install_worker.start()

    def _start_pip_install(self, variant):
        """pip fallback: install torch + Auto-Time deps from the PyTorch/PyPI indexes.

        Used when the prebuilt runtime cannot be fetched. Emits progress
        signals during install, then result_ready on completion.
        """
        print(f"[DBG Install] _start_pip_install variant='{variant}'", flush=True)
        gpu = detect_gpu()
        install_args = get_torch_install_args(gpu)
        print(f"[DBG Install] GPU detect: {gpu}", flush=True)

        # Override variant if user chose "cpu" fallback
        if variant == "cpu":
            install_args = get_torch_install_args({"torch_variant": "cpu"})
            print("[DBG Install] Override to CPU variant")

        # Split: torch packages install from GPU-specific index (no extra-index-url
        # so pip can't fall back to CUDA torch on PyPI). Auto-Time deps install separately
        # from PyPI (with extra-index-url for safety).
        torch_pkgs = install_args["packages"]
        auto_time_pkgs = _AUTO_TIME_DEPS
        index_url = install_args.get("index_url")
        print(f"[DBG Install] Torch packages: {torch_pkgs}", flush=True)
        print(f"[DBG Install] Auto-Time packages: {auto_time_pkgs}", flush=True)
        print(f"[DBG Install] Index URL: {index_url}", flush=True)

        # Check if we need to force-reinstall due to torch variant mismatch
        force = False
        if variant != "cpu":
            ts = check_torch_status()
            if ts.get("installed") and not ts.get("matches_gpu"):
                force = True
                print(f"[DBG Install] Torch mismatch — will force reinstall (current={ts.get('variant')})", flush=True)
                self.debug_log.emit(f"[CMD] Torch variant mismatch detected: {ts.get('variant')} — forcing reinstall")

        self._install_worker = _InstallWorker(torch_pkgs, auto_time_pkgs, index_url, force_reinstall=force)
        self._install_worker.progress.connect(self.progress.emit)
        self._install_worker.dbg_output.connect(self.debug_log.emit)
        self._install_worker.finished.connect(self._on_install_finished)
        self._requested_variant = variant
        self._install_worker.start()

    def _on_install_finished(self, success, message):
        """Handle install completion (runtime tarball or pip fallback)."""
        print(f"[DBG Install] finished: success={success}, message='{message}'", flush=True)
        # Prebuilt-runtime source unavailable -> retry with the pip path.
        if not success and getattr(self._install_worker, "should_fallback", False):
            self.debug_log.emit("[AT] runtime source unavailable — falling back to pip install")
            self.progress.emit("Runtime download unavailable — using pip fallback…")
            self._start_pip_install(getattr(self, "_requested_variant", "cpu"))
            return
        if success:
            # Verify actual torch capability (not hardware) — this runs in a
            # subprocess so it sees the freshly installed torch, not stale cache.
            requested = getattr(self, '_requested_variant', None)
            actual = self._verify_torch_capability()
            print(f"[DBG Install] requested_variant={requested}, actual_torch={actual}", flush=True)

            variant = actual.get("variant", "cpu")
            gpu_name = actual.get("gpu_name", "Unknown GPU")
            device = actual.get("device", "cpu")

            # Re-initialize backend with the device that torch actually supports
            self._backend = AutoTimeBackend(
                device=device,
            progress_callback=lambda msg, pct: self.progress.emit(msg),
            )
            self.result_ready.emit(json.dumps({
                "status": "installed",
                "message": message,
                "variant": variant,
                "gpu_name": gpu_name,
                "demucs_device": variant,
                "auto_time_backends": self._backend.backends,
            }))
            # Invalidate the cached check_setup result so the next call
            # re-runs detection with the freshly installed torch packages.
            self._last_check_setup_result = None
            self.show_desktop_notification("Auto-Time Setup Complete", message or "Packages installed successfully")
            self.play_sound("pop.wav")
        else:
            self.error.emit(message)
            self.show_desktop_notification("Auto-Time Setup Failed", message)
            self.play_sound("pop.wav")

    def _verify_torch_capability(self):
        """Verify what torch actually supports via subprocess.
        Runs in a fresh Python process to avoid stale module cache in the Qt process.
        Returns dict with variant, device, gpu_name.
        """
        try:
            proc = subprocess.run(
                [resolve_auto_time_python(), "-s", "-c",
                 "import json, torch; "
                 "c = torch.cuda.is_available(); "
                 "x = bool(getattr(torch,'xpu',None) and torch.xpu.is_available()); "
                 "h = getattr(torch.version, 'hip', None); "
                 "n = torch.cuda.device_count() if c else (torch.xpu.device_count() if x else 0); "
                 "name = (torch.cuda.get_device_name(0) if c and n > 0 else "
                 "        (torch.xpu.get_device_name(0) if x and n > 0 else 'Unknown GPU')); "
                 "print(json.dumps({'version': torch.__version__, 'cuda': c, 'xpu': x, 'hip': h, 'count': n, 'name': name}))"],
                capture_output=True, text=True, timeout=15,
                env=auto_time_env(),
            )
            for line in proc.stdout.strip().split("\n"):
                line = line.strip()
                if line.startswith("{"):
                    info = json.loads(line)
                    cuda = info.get("cuda", False)
                    xpu = info.get("xpu", False)
                    hip = info.get("hip")
                    gpu_name = info.get("name", "Unknown GPU")

                    if (cuda or xpu):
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
                                capture_output=True, text=True, timeout=120,
                                env=auto_time_env(),
                            )
                            compute_ok = (r2.returncode == 0
                                          and "COMPUTE_OK" in (r2.stdout or ""))
                        except Exception:
                            compute_ok = False
                        if not compute_ok:
                            return {"variant": "cpu", "device": "cpu",
                                    "gpu_name": f"{gpu_name} (GPU compute failed)"}

                    if cuda and hip:
                        variant = f"rocm{hip[:5]}" if hip else "rocm"
                        device = "cuda"  # PyTorch uses "cuda" for ROCm via HIP
                    elif cuda:
                        variant = "cuda"
                        device = "cuda"
                    elif xpu:
                        variant = "xpu"
                        device = "xpu"
                    else:
                        variant = "cpu"
                        device = "cpu"
                        gpu_name = "None (CPU-only torch)"

                    return {"variant": variant, "device": device, "gpu_name": gpu_name}
        except Exception as e:
            print(f"[DBG Install] _verify_torch_capability failed: {e}", flush=True)

        # Fallback: fall back to hardware detection
        from app.gpu_detect import detect_gpu
        gpu = detect_gpu()
        variant = gpu.get("torch_variant", "cpu")
        if variant == "xpu":
            return {"variant": "xpu", "device": "xpu", "gpu_name": gpu.get("name", "Unknown GPU")}
        if variant.startswith("rocm") or variant.startswith("cuda"):
            return {"variant": variant, "device": "cuda", "gpu_name": gpu.get("name", "Unknown GPU")}
        return {"variant": "cpu", "device": "cpu", "gpu_name": "None (CPU)"}

    # ── Config Persistence ──

    @pyqtSlot(result=str)
    def load_config(self):
        """Return the in-memory config cache as JSON.

        Always serves the freshest values, even if a debounced write is
        still pending. The cache is populated at __init__ from disk and
        kept in sync via save_config.
        """
        try:
            return json.dumps(self._config_cache)
        except Exception as e:
            print(f"[Config] load failed: {e}")
            return "{}"

    @pyqtSlot(result=str)
    def get_license(self):
        """Return the contents of LICENSE (AGPL v3) for the About modal,
        or an empty string if the file isn't found.

        The frozen/AppImage build bundles LICENSE under ``sys._MEIPASS``;
        a source checkout keeps it at the project root. Check the likely
        locations so the modal works in both.
        """
        import sys

        candidates = []
        try:
            candidates.append(Path(__file__).resolve().parent.parent / "LICENSE")
        except Exception:
            pass
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            candidates.append(Path(meipass) / "LICENSE")
        for anchor in (sys.executable, sys.argv[0] if sys.argv else ""):
            if not anchor:
                continue
            try:
                candidates.append(Path(anchor).resolve().parent / "LICENSE")
            except Exception:
                pass
        for path in candidates:
            try:
                if path.is_file():
                    return path.read_text(encoding="utf-8")
            except OSError:
                continue
        print("[Bridge] get_license: LICENSE not found in any known location")
        return ""

    @pyqtSlot(result=str)
    def get_app_version(self):
        """Return the app version for the About tab (single source of truth:
        app.__version__)."""
        try:
            from app import __version__
            return str(__version__)
        except Exception as e:
            print(f"[Bridge] get_app_version failed: {e}")
            return ""

    # ── File associations / external files ──

    @pyqtSlot(str, result=str)
    def resolve_open_files(self, paths_json):
        """Resolve external paths into library or transient playable songs."""
        try:
            paths = json.loads(paths_json or "[]")
            if not isinstance(paths, list):
                return json.dumps({"songs": [], "errors": []})
            from app.open_files import resolve_open_paths
            return resolve_open_paths(paths)
        except Exception as e:
            print(f"[Bridge] resolve_open_files failed: {e}")
            return json.dumps({"songs": [], "errors": [{"error": str(e)}]})

    @pyqtSlot(result=str)
    def export_diagnostics(self):
        """Create a diagnostics zip and return {ok, path, size, error?}."""
        try:
            from app.diagnostics import create_diagnostics_zip
            return json.dumps(create_diagnostics_zip())
        except Exception as e:
            print(f"[Bridge] export_diagnostics failed: {e}")
            return json.dumps({"ok": False, "error": str(e)})

    @pyqtSlot(result=str)
    def get_file_association_status(self):
        try:
            from app.file_associations import association_status
            return json.dumps(association_status())
        except Exception as e:
            print(f"[Bridge] get_file_association_status failed: {e}")
            return "{}"

    @pyqtSlot(result=str)
    def set_default_audio_player(self):
        try:
            from app.desktop_integration import ensure_menu_entry
            ensure_menu_entry()
            from app.file_associations import set_default_audio_player as _set_default
            return json.dumps(_set_default())
        except Exception as e:
            print(f"[Bridge] set_default_audio_player failed: {e}")
            return json.dumps({"ok": False, "error": str(e)})

    # ── Optical disc (CD/DVD/BD) ──

    @pyqtSlot(result=bool)
    def cd_is_busy(self):
        """True while any operation owns the optical drive."""
        return bool(
            self._cd_burn_active
            or self._cd_backup_active
            or self._cd_audio_burn_active
            or self._cd_restore_active
            or self._cd_rip_active
            or self._cd_data_scan_active
        )

    @pyqtSlot(str, result=str)
    def cd_status(self, device=""):
        """Return drive/media/TOC state for the Disks page as JSON."""
        try:
            data = cd_detect.status(str(device or ""))
            payload = json.dumps(data)
            self.cd_state.emit(payload)
            return payload
        except Exception as e:
            print(f"[Bridge] cd_status failed: {e}")
            self.cd_error.emit("status", str(e))
            return json.dumps({"ok": False, "drives": [], "selected": "",
                               "active": None, "error": str(e)})

    @pyqtSlot(str, result=bool)
    def cd_scan_data(self, device):
        """Start a background scan for playable audio on a data disc."""
        if self._cd_burn_active or self._cd_backup_active or self._cd_audio_burn_active:
            return False
        device = str(device or "")
        cancel = threading.Event()
        with self._cd_data_scan_lock:
            if self._cd_data_scan_active:
                return self._cd_data_scan_device == device
            self._cd_data_scan_active = True
            self._cd_data_scan_device = device
            self._cd_data_scan_cancel = cancel

        def _run():
            try:
                from app.cd.data_disc import scan_audio
                result = scan_audio(device, include_covers=False, cancel_event=cancel)
            except Exception as e:
                print(f"[Bridge] cd_scan_data failed: {e}")
                result = {"ok": False, "error": str(e), "files": []}
            with self._cd_data_scan_lock:
                self._cd_data_scan_active = False
                self._cd_data_scan_device = ""
                self._cd_data_scan_cancel = None
            if cancel.is_set():
                return
            try:
                self.cd_data_scan.emit(device, json.dumps(result))
            except Exception:
                pass
            if not isinstance(result, dict) or not result.get("ok"):
                return
            files = result.get("files") or []
            if not files:
                return
            try:
                from app.cd.data_disc import extract_covers
                covers = extract_covers(files, cancel_event=cancel)
                if covers and not cancel.is_set():
                    self.cd_data_covers.emit(device, json.dumps(covers))
            except Exception as e:
                print(f"[Bridge] cd_data_covers failed: {e}")

        thread = threading.Thread(target=_run, daemon=True, name="cd-data-scan")
        with self._cd_data_scan_lock:
            self._cd_data_scan_thread = thread
        thread.start()
        return True

    def _restore_history(self) -> list[dict]:
        history = self._config_cache.get("cd_restore_history")
        if not isinstance(history, list):
            return []
        cutoff = time.time() - 30 * 24 * 3600
        return [item for item in history
                if isinstance(item, dict) and float(item.get("restored_at") or 0) >= cutoff]

    def _restore_recent_at(self, backup_key: str, volume: int) -> float:
        recent = 0.0
        for item in self._restore_history():
            if str(item.get("backup_key") or "") != backup_key:
                continue
            if int(item.get("volume") or 0) != volume:
                continue
            recent = max(recent, float(item.get("restored_at") or 0))
        return recent

    def _record_restore_volume(self, backup_key: str, volume: int) -> None:
        history = self._restore_history()
        history.append({
            "backup_key": backup_key,
            "volume": int(volume),
            "restored_at": time.time(),
        })
        self._config_cache["cd_restore_history"] = history[-300:]
        self._config_save_timer.start()

    @pyqtSlot(str, result=bool)
    def cd_restore_scan(self, device):
        """Mount a backup disc and read its aria-backup.json manifest."""
        if self._cd_burn_active or self._cd_backup_active or self._cd_audio_burn_active:
            return False
        device = str(device or "")
        with self._cd_restore_lock:
            if self._cd_restore_active:
                return False
            self._cd_restore_active = True

        def _run():
            try:
                from app.cd.restore import scan
                summary = scan(device)
            except Exception as e:
                print(f"[Bridge] cd_restore_scan failed: {e}")
                summary = {"ok": False, "error": str(e)}
            with self._cd_restore_lock:
                self._cd_restore_active = False
                if summary.get("ok"):
                    backup_key = str(summary.get("backup_id") or "")
                    if not backup_key:
                        backup_key = "|".join([
                            str(summary.get("created_utc") or ""),
                            str(summary.get("app_version") or ""),
                            str(summary.get("volumes_total") or 1),
                            str(summary.get("root_hint") or ""),
                        ])
                    total = int(summary.get("volumes_total") or 1)
                    volume = int(summary.get("volume") or 1)
                    session = self._cd_restore_session or {}
                    new_session = (
                        not session
                        or str(session.get("backup_key") or "") != backup_key
                        or int(session.get("volumes_total") or 0) != total
                    )
                    if new_session:
                        session = {
                            "backup_key": backup_key,
                            "volumes_total": total,
                            "restored_volumes": set(),
                            "target_root": "",
                            "mode": "merge",
                        }
                    session.update({
                        "device": device,
                        "mount_point": summary.get("mount_point"),
                        "manifest_path": summary.get("manifest_path"),
                        "volume": volume,
                    })
                    restored = set(session.get("restored_volumes") or set())
                    recent_at = self._restore_recent_at(backup_key, volume)
                    summary["backup_key"] = backup_key
                    summary["new_session"] = new_session
                    summary["restored_volumes"] = sorted(restored)
                    summary["missing_volumes"] = [
                        n for n in range(1, total + 1) if n not in restored
                    ]
                    summary["duplicate_recent"] = recent_at > 0 and (time.time() - recent_at) < 24 * 3600
                    summary["duplicate_at"] = recent_at
                    self._cd_restore_session = session
                else:
                    self._cd_restore_session = None
            try:
                self.cd_restore_ready.emit(json.dumps(summary))
            except Exception:
                pass

        threading.Thread(target=_run, daemon=True, name="cd-restore-scan").start()
        return True

    @pyqtSlot(str, str, result=bool)
    def cd_restore_start(self, mode, target_root):
        """Restore the currently scanned backup volume."""
        if self._cd_burn_active or self._cd_backup_active or self._cd_audio_burn_active:
            return False
        with self._cd_restore_lock:
            session = dict(self._cd_restore_session or {})
            if not session or self._cd_restore_cancel is not None:
                return False
            session["mode"] = "replace" if str(mode or "").lower() == "replace" else "merge"
            session["target_root"] = str(target_root or "")
            self._cd_restore_session = session
            cancel = threading.Event()
            self._cd_restore_cancel = cancel
        job = "restore"

        def _progress(info):
            try:
                self.cd_progress.emit(job, json.dumps(info))
            except Exception:
                pass

        def _log(line):
            try:
                self.cd_log.emit(job, str(line))
            except Exception:
                pass

        def _run():
            try:
                from app.cd.restore import restore
                manifest_path = str(session.get("manifest_path") or "")
                mount_point = str(session.get("mount_point") or "")
                manifest = {}
                if manifest_path:
                    manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
                result = restore(manifest, mount_point, manifest_path, mode,
                                 target_root, cancel, _progress, _log)
                if not cancel.is_set():
                    with self._cd_restore_lock:
                        session = self._cd_restore_session or {}
                        backup_key = str(session.get("backup_key") or result.get("backup_id") or "")
                        total = int(session.get("volumes_total") or result.get("volumes_total") or 1)
                        volume = int(result.get("volume") or session.get("volume") or 1)
                        restored = set(session.get("restored_volumes") or set())
                        if result.get("ok") and not result.get("cancelled"):
                            restored.add(volume)
                            session["restored_volumes"] = restored
                            self._cd_restore_session = session
                            self._record_restore_volume(backup_key, volume)
                        missing = [n for n in range(1, total + 1) if n not in restored]
                        result["backup_key"] = backup_key
                        result["restored_volumes"] = sorted(restored)
                        result["missing_volumes"] = missing
                        result["complete"] = not missing
                        result["volumes_total"] = total
                    self.cd_done.emit(job, json.dumps(result))
                    if int(result.get("imported") or 0) > 0:
                        try:
                            self.player_event.emit(
                                "library_import_done",
                                {"result": json.dumps({
                                    "imported": int(result.get("imported") or 0),
                                    "skipped": int(result.get("import_skipped") or 0),
                                    "errors": int(result.get("import_errors") or 0),
                                })},
                            )
                        except Exception:
                            pass
            except Exception as e:
                print(f"[Bridge] cd_restore_start failed: {e}")
                try:
                    self.cd_error.emit(job, str(e))
                except Exception:
                    pass
            finally:
                with self._cd_restore_lock:
                    self._cd_restore_cancel = None

        threading.Thread(target=_run, daemon=True, name="cd-restore").start()
        return True

    @pyqtSlot()
    def cd_restore_cancel(self):
        with self._cd_restore_lock:
            cancel = self._cd_restore_cancel
        if cancel is not None:
            cancel.set()

    @pyqtSlot(str, result=bool)
    def convert_start(self, options_json):
        """Start an audio conversion job."""
        if self._convert_active:
            return False
        try:
            options = json.loads(options_json or "{}")
        except Exception as e:
            print(f"[Bridge] convert_start parse failed: {e}")
            return False
        if not isinstance(options, dict):
            return False
        cancel = threading.Event()
        self._convert_cancel = cancel
        self._convert_active = True
        job = "convert"

        def _progress(info):
            try:
                self.convert_progress.emit(job, json.dumps(info))
            except Exception:
                pass

        def _log(line):
            try:
                self.convert_log.emit(job, str(line))
            except Exception:
                pass

        def _run():
            try:
                from app.convert import convert, prepare
                info = prepare(options)
                if not info.get("ok"):
                    self.convert_error.emit(job, str(info.get("error") or "Could not prepare conversion."))
                    return
                conflicts = info.get("conflicts") or []
                actions: list[str] = []
                policy = str(options.get("duplicate_action") or "ask")
                if conflicts and policy == "ask":
                    event = threading.Event()
                    self._convert_conflict_event = event
                    self._convert_conflict_actions = None
                    self.convert_conflicts.emit(json.dumps(conflicts))
                    while not event.wait(0.25):
                        if cancel.is_set():
                            return
                    actions = list(self._convert_conflict_actions or [])
                    if self._convert_conflict_actions is None:
                        return
                result = convert(info.get("plans") or [], conflicts, options,
                                 actions, cancel, _progress, _log)
                if not cancel.is_set():
                    self.convert_done.emit(job, json.dumps(result))
            except Exception as e:
                print(f"[Bridge] convert_start failed: {e}")
                try:
                    self.convert_error.emit(job, str(e))
                except Exception:
                    pass
            finally:
                self._convert_active = False
                self._convert_cancel = None
                self._convert_conflict_event = None
                self._convert_conflict_actions = None

        threading.Thread(target=_run, daemon=True, name="aria-convert").start()
        return True

    @pyqtSlot(str, result=bool)
    def convert_resolve_conflicts(self, actions_json):
        try:
            actions = json.loads(actions_json or "[]")
            if not isinstance(actions, list):
                return False
            self._convert_conflict_actions = [str(a or "skip") for a in actions]
            event = self._convert_conflict_event
            if event is not None:
                event.set()
            return True
        except Exception as e:
            print(f"[Bridge] convert_resolve_conflicts failed: {e}")
            return False

    @pyqtSlot()
    def convert_cancel(self):
        cancel = self._convert_cancel
        if cancel is not None:
            cancel.set()
        event = self._convert_conflict_event
        if event is not None:
            event.set()

    @pyqtSlot(result=str)
    def pick_cd_device(self):
        """Open a file picker at /dev so the user can choose a device node."""
        try:
            from PyQt6.QtWidgets import QApplication
            parent = QApplication.activeWindow()
            start = "/dev" if Path("/dev").is_dir() else str(Path.home())
            path, _ = QFileDialog.getOpenFileName(
                parent,
                "Select optical drive",
                start,
                "All files (*)",
                options=QFileDialog.Option.DontUseNativeDialog,
            )
            return path or ""
        except Exception as e:
            print(f"[Bridge] pick_cd_device failed: {e}")
            return ""

    @pyqtSlot(str, result=str)
    def cd_eject(self, device):
        """Stop CD playback (if any), eject the drive, and return JSON."""
        try:
            self._stop_cd(restore_music=True)
            result = cd_detect.eject_drive(str(device or ""))
            print(f"[CD] eject result: {result}")
            return json.dumps(result)
        except Exception as e:
            print(f"[Bridge] cd_eject failed: {e}")
            return json.dumps({"ok": False, "error": str(e)})

    @pyqtSlot(str, result=bool)
    def cd_forget_disc(self, disc_id):
        """Forget both cached detected metadata and user edits for a disc."""
        disc_id = str(disc_id or "").strip()
        if not disc_id:
            return False
        try:
            from app.cd.metadata_cache import forget_cached
            from app.cd.overrides import forget_override
            forget_cached(disc_id)
            forget_override(disc_id)
            print(f"[CD] forgot saved info for {disc_id}")
            return True
        except Exception as e:
            print(f"[Bridge] cd_forget_disc failed: {e}")
            return False

    def _cd_apply_overrides(self, disc_id, device, result):
        if not device:
            return result
        try:
            from app.cd.overrides import (
                apply_override,
                audio_fingerprint,
                get_override,
                needs_fingerprint,
            )
            fingerprint = ""
            if needs_fingerprint(disc_id):
                probe = cd_detect.probe_drive(device)
                fingerprint = audio_fingerprint(device, probe.get("tracks") or [])
            override = get_override(disc_id, fingerprint)
            if override:
                print(f"[CD] using saved user metadata for {disc_id}")
                result = apply_override(result, override)
        except Exception as override_exc:
            print(f"[CD] override load failed: {override_exc}")
        return result

    def _cd_lookup_uncached(self, disc_id, device):
        from app.cd.metadata import lookup_disc_id
        print(f"[CD] MusicBrainz lookup for {disc_id}")
        result = lookup_disc_id(disc_id)
        need_text = not result.get("found") or not result.get("album")
        tracks = result.get("tracks")
        if isinstance(tracks, dict) and tracks:
            need_text = need_text or any(
                not (info.get("title") if isinstance(info, dict) else "")
                for info in tracks.values()
            )
        text = {}
        if need_text and device and self._config_cache.get("cd_text_read", True):
            try:
                from app.cd.cdtext import merge_cdtext, read_cdtext
                text = read_cdtext(device)
                if text:
                    print(f"[CD] CD-Text found: {text.get('album') or ''}")
                    result = merge_cdtext(result, text)
            except Exception as text_exc:
                print(f"[CD] CD-Text lookup failed: {text_exc}")

        tracks = result.get("tracks")
        missing_tracks = isinstance(tracks, dict) and bool(tracks) and any(
            not (info.get("title") if isinstance(info, dict) else "")
            for info in tracks.values()
        )
        need_name_search = (
            not result.get("found")
            or not result.get("year")
            or not result.get("cover_url")
            or missing_tracks
        )
        name_artist = str(text.get("artist") or result.get("artist") or "")
        name_album = str(text.get("album") or result.get("album") or "")
        if need_name_search and name_artist and name_album:
            try:
                from app.cd.metadata import lookup_release_by_name, merge_missing
                print(f"[CD] MusicBrainz name lookup: {name_artist} - {name_album}")
                name_result = lookup_release_by_name(name_artist, name_album, disc_id)
                if name_result:
                    result = merge_missing(result, name_result)
            except Exception as name_exc:
                print(f"[CD] MusicBrainz name lookup failed: {name_exc}")
        return result

    @pyqtSlot(str, str, bool)
    def cd_lookup(self, disc_id, device="", force=False):
        """Look up album/track metadata for a Disc ID in the background."""
        disc_id = str(disc_id or "").strip()
        device = str(device or "").strip()
        if not disc_id:
            return
        with self._cd_lookup_lock:
            if self._cd_lookup_disc == disc_id:
                return
            self._cd_lookup_disc = disc_id

        def _run():
            try:
                from app.cd.metadata_cache import get_cached, save_cached
                result = None if force else get_cached(disc_id)
                if result:
                    print(f"[CD] using cached metadata for {disc_id}")
                else:
                    result = self._cd_lookup_uncached(disc_id, device)
                    if result.get("found"):
                        save_cached(disc_id, result)
                result = self._cd_apply_overrides(disc_id, device, result)
            except Exception as e:
                print(f"[Bridge] cd_lookup failed: {e}")
                result = {"ok": False, "disc_id": disc_id, "error": str(e)}
            try:
                self.cd_metadata.emit(json.dumps(result))
            finally:
                with self._cd_lookup_lock:
                    if self._cd_lookup_disc == disc_id:
                        self._cd_lookup_disc = ""

        threading.Thread(target=_run, daemon=True, name="cd-metadata").start()

    @pyqtSlot(str)
    def save_config(self, config_json):
        """Merge incoming keys into in-memory cache and schedule a debounced
        write to ~/.config/Aria/config.json.

        Calls from JS may pass a partial blob (e.g. {volume: 0.5}). The
        merge keeps all previously-saved keys intact. Writes are coalesced
        with a 300ms debounce so a slider drag (60+ events/sec) becomes a
        single disk write.
        """
        try:
            new_keys = json.loads(config_json or "{}")
        except Exception as e:
            print(f"[Config] save_config: invalid JSON, ignoring: {e}")
            return
        if not isinstance(new_keys, dict):
            return
        # Editor undo history and working session are persisted via their own
        # bridge methods, never via the general config path (they can be
        # multi-MB and were stuttering the UI on every flush).
        new_keys.pop("history", None)
        new_keys.pop("session", None)
        self._config_cache.update(new_keys)
        if self._config_save_timer.isActive():
            self._config_save_timer.stop()
        self._config_save_timer.start()

    def _flush_config(self):
        """Coalesce the config write and hand it to the background flusher
        thread. Runs on the Qt main thread but only does a cheap snapshot."""
        cache = getattr(self, "_config_cache", None)
        if not isinstance(cache, dict) or not cache:
            return
        snapshot = dict(cache)
        with self._flush_cond:
            self._flush_pending = snapshot
            self._flush_cond.notify()

    def _flush_worker(self):
        """Drain snapshots on a background thread and write them atomically."""
        while True:
            with self._flush_cond:
                while self._flush_pending is None and not self._flush_stop:
                    self._flush_cond.wait()
                snapshot = self._flush_pending
                self._flush_pending = None
                if snapshot is None:
                    return
            self._write_config_snapshot(snapshot)

    def _write_config_snapshot(self, snapshot: dict) -> None:
        """Atomic write of a config snapshot to disk (worker thread)."""
        try:
            _CONFIG_DIR.mkdir(parents=True, exist_ok=True)
            tmp = _CONFIG_FILE.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(snapshot, indent=2), encoding="utf-8")
            os.replace(str(tmp), str(_CONFIG_FILE))
            logger.debug(
                "[Config] flushed %d keys to %s", len(snapshot), _CONFIG_FILE
            )
        except Exception as e:
            print(f"[Config] flush failed: {e}")

    def flush_config(self):
        """Force a synchronous write on shutdown, then stop the flusher."""
        if self._config_save_timer.isActive():
            self._config_save_timer.stop()
        cache = getattr(self, "_config_cache", None)
        if isinstance(cache, dict) and cache:
            self._write_config_snapshot(dict(cache))
        try:
            with self._flush_cond:
                self._flush_stop = True
                self._flush_cond.notify()
            self._flush_thread.join(timeout=2)
        except Exception:
            pass

    @pyqtSlot(result=str)
    def get_editor_history(self):
        """Return the lyrics-editor undo history JSON (or "null" if none)."""
        try:
            if _HISTORY_FILE.exists():
                return _HISTORY_FILE.read_text(encoding="utf-8")
        except Exception as e:
            print(f"[Bridge] get_editor_history failed: {e}")
        return "null"

    @pyqtSlot(str)
    def save_editor_history(self, history_json):
        """Persist the lyrics-editor undo history to its own file. Passing
        null/empty removes the file."""
        try:
            data = json.loads(history_json or "null")
            if data is None:
                try:
                    _HISTORY_FILE.unlink()
                except FileNotFoundError:
                    pass
                return
            _CONFIG_DIR.mkdir(parents=True, exist_ok=True)
            tmp = _HISTORY_FILE.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(data), encoding="utf-8")
            os.replace(str(tmp), str(_HISTORY_FILE))
        except Exception as e:
            print(f"[Bridge] save_editor_history failed: {e}")

    @pyqtSlot(result=str)
    def get_editor_session(self):
        """Return the lyrics-editor working session JSON (or "null" if none)."""
        try:
            if _SESSION_FILE.exists():
                return _SESSION_FILE.read_text(encoding="utf-8")
        except Exception as e:
            print(f"[Bridge] get_editor_session failed: {e}")
        return "null"

    @pyqtSlot(str)
    def save_editor_session(self, session_json):
        """Persist the lyrics-editor working session to its own file. Passing
        null/empty removes the file."""
        try:
            data = json.loads(session_json or "null")
            if data is None:
                try:
                    _SESSION_FILE.unlink()
                except FileNotFoundError:
                    pass
                return
            _CONFIG_DIR.mkdir(parents=True, exist_ok=True)
            tmp = _SESSION_FILE.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(data), encoding="utf-8")
            os.replace(str(tmp), str(_SESSION_FILE))
        except Exception as e:
            print(f"[Bridge] save_editor_session failed: {e}")

    @pyqtSlot(str)
    def js_log(self, message):
        """Forward a JS console.log() message to the Python logger.

        Used by the JS shim in app.js to forward aria-player-tagged
        console output to the terminal. Routed through the existing
        debug_log signal so the message lands in stdout via main.py's
        _on_bridge_debug handler.
        """
        self.debug_log.emit(f"[JS] {message}")

    @pyqtSlot(str, str)
    def show_desktop_notification(self, title, body):
        """Show a native desktop notification (used when Auto-Time completes
        in the background). Falls back silently if no method is available,
        so the app never hangs or errors on headless setups."""
        try:
            if shutil.which("notify-send"):
                subprocess.run(
                    ["notify-send", "--app-name=Aria", title, body],
                    timeout=3,
                    check=False,
                )
                return
        except Exception as e:
            print(f"[Bridge] notify-send failed: {e}")
        try:
            from PyQt6.QtDBus import QDBusConnection, QDBusInterface

            conn = QDBusConnection.sessionBus()
            if conn.isConnected():
                iface = QDBusInterface(
                    "org.freedesktop.Notifications",
                    "/org/freedesktop/Notifications",
                    "org.freedesktop.Notifications",
                    conn,
                )
                if iface.isValid():
                    iface.call(
                        "Notify", "Aria", 0,
                        "audio-x-generic", title, body,
                        [], {}, 3000,
                    )
        except Exception as e:
            print(f"[Bridge] dbus notification failed: {e}")

    @pyqtSlot(str)
    def play_sound(self, name):
        """Play a short wav from the sounds/ directory at the current music
        volume (used as a completion cue). Logs and ignores on any failure."""
        try:
            from PyQt6.QtCore import QUrl
            from PyQt6.QtMultimedia import QSoundEffect

            path = Path(__file__).resolve().parent.parent / "sounds" / name
            if not path.is_file():
                print(f"[Bridge] sound not found: {path}")
                return
            if not hasattr(self, "_sounds"):
                self._sounds = {}
            effect = self._sounds.get(name)
            if effect is None:
                effect = QSoundEffect()
                effect.setSource(QUrl.fromLocalFile(str(path)))
                self._sounds[name] = effect
            try:
                effect.setVolume(self._audio().volume)
            except Exception:
                pass
            effect.play()
        except Exception as e:
            print(f"[Bridge] play_sound failed: {e}")

    @pyqtSlot(str, str, result=bool)
    def save_file_to_path(self, filepath, content):
        """Save content to an arbitrary file path. Returns True on success so
        the JS save flow can surface failures instead of silently clearing the
        unsaved-work flag. Content can be a string (text) or base64-encoded
        bytes.

        Path is restricted to existing directories and lyric-export
        extensions so a compromised renderer can't write anywhere on disk."""
        try:
            p = _safe_export_path(filepath)
            if p is None:
                print(f"[Save] rejected write to {filepath}: not a lyric-export path")
                return False
            # Check if content is base64-encoded binary data (starts with header)
            if content and content.startswith('::base64::'):
                import base64
                raw = base64.b64decode(content[10:])
                p.write_bytes(raw)
            else:
                p.write_text(content, encoding="utf-8")
            return True
        except Exception as e:
            print(f"[Save] write failed: {filepath}: {e}")
            return False

    @pyqtSlot(str, str)
    def save_debug_file(self, name, content):
        """Write a debug file into ~/.cache/Aria/debug/ (Auto-Time tuning).
        The name is reduced to a plain basename so a compromised renderer
        can't traverse out of the debug directory."""
        try:
            safe = _safe_debug_filename(name)
            if safe is None:
                print(f"[Debug] rejected debug filename: {name}")
                return
            from app.paths import CACHE_DIR
            d = CACHE_DIR / "debug"
            d.mkdir(parents=True, exist_ok=True)
            (d / safe).write_text(content, encoding="utf-8")
            print(f"[Debug] saved {d / safe}")
        except Exception as e:
            print(f"[Debug] save_debug_file failed: {e}")

    @pyqtSlot(str, str, result=bool)
    def rename_file(self, old_path, new_path):
        """Rename (or move) a file. Used to back up old-format sidecar lyrics.
        Both paths must be lyric-export paths (see _safe_export_path) so a
        compromised renderer can't move arbitrary files."""
        try:
            src = _safe_export_path(old_path)
            dst = _safe_export_path(new_path)
            if src is None or dst is None:
                print(f"[Save] rejected rename: {old_path} -> {new_path}")
                return False
            if not src.exists():
                return False
            src.rename(dst)
            return True
        except Exception as e:
            print(f"[Save] rename failed: {old_path} -> {new_path}: {e}")
            return False

    # ── Custom Theme Presets Persistence ──
    # _THEMES_FILE comes from app.paths (custom_themes.json, config dir).

    @pyqtSlot(result=str)
    def load_themes(self):
        """Load custom theme presets from ~/.config/Aria/custom_themes.json."""
        try:
            if _THEMES_FILE.exists():
                return _THEMES_FILE.read_text(encoding="utf-8")
        except Exception as e:
            print(f"[Themes] load failed: {e}")
        return "[]"

    @pyqtSlot(str)
    def save_themes(self, themes_json):
        """Save custom theme presets to ~/.config/Aria/custom_themes.json."""
        try:
            _CONFIG_DIR.mkdir(parents=True, exist_ok=True)
            _THEMES_FILE.write_text(themes_json, encoding="utf-8")
        except Exception as e:
            print(f"[Themes] save failed: {e}")

    @pyqtSlot(str, str)
    def set_taskbar_icon(self, bg_panel, accent):
        """Render the thumbnail logo with theme colors and set as window icon."""
        try:
            from PyQt6.QtSvg import QSvgRenderer
            from PyQt6.QtGui import QIcon, QPixmap, QPainter
            from PyQt6.QtCore import QByteArray, Qt

            svg = THUMBNAIL_SVG.replace('{BG_PANEL}', bg_panel).replace('{ACCENT}', accent)
            renderer = QSvgRenderer(QByteArray(svg.encode()))
            pixmap = QPixmap(256, 256)
            pixmap.fill(Qt.GlobalColor.transparent)
            painter = QPainter(pixmap)
            renderer.render(painter)
            painter.end()

            icon = QIcon(pixmap)
            from PyQt6.QtWidgets import QApplication
            app = QApplication.instance()
            if app is not None:
                app.setWindowIcon(icon)
            window = self.parent() if hasattr(self, 'parent') else None
            if window and hasattr(window, 'setWindowIcon'):
                window.setWindowIcon(icon)
            try:
                from app.desktop_integration import install_icon_svg
                install_icon_svg(svg)
            except Exception as e:
                print(f"[Taskbar] icon file failed: {e}")
        except Exception as e:
            print(f"[Taskbar] icon failed: {e}")

    # ── Library ──

    @pyqtSlot(result=str)
    def get_library(self):
        """Return the full music library as JSON."""
        try:
            started = time.perf_counter()
            result = get_library_json()
            elapsed = (time.perf_counter() - started) * 1000
            print(f"[aria-player][Perf] get_library_json: {elapsed:.1f}ms ({len(result)} chars)")
            return result
        except Exception as e:
            print(f"[Library] get_library failed: {e}")
            return "[]"

    @pyqtSlot(int, result=str)
    def get_song(self, song_id):
        """Return a single song as JSON by id."""
        try:
            from app.library import get_song
            song = get_song(song_id)
            return json.dumps(song, default=str) if song else "{}"
        except Exception as e:
            print(f"[Library] get_song failed: {e}")
            return "{}"

    @pyqtSlot(str, result=str)
    def search_songs(self, query):
        """Search songs by title, artist, or album."""
        try:
            from app.library import search_songs as _search
            return json.dumps(_search(query), default=str)
        except Exception as e:
            print(f"[Library] search_songs failed: {e}")
            return "[]"

    @pyqtSlot(str, result=int)
    def insert_song(self, song_json):
        """Insert a song from JSON. Returns the new song id."""
        try:
            from app.library import insert_song
            return insert_song(json.loads(song_json))
        except Exception as e:
            print(f"[Library] insert_song failed: {e}")
            return -1

    @pyqtSlot(str, result=bool)
    def update_song(self, song_json):
        """Update a song from JSON (must include 'id' field)."""
        try:
            from app.library import update_song
            data = json.loads(song_json)
            song_id = data.pop("id", None)
            if song_id is None:
                return False
            return update_song(song_id, **data)
        except Exception as e:
            print(f"[Library] update_song failed: {e}")
            return False

    def queue_native_drops(self, paths):
        """Store local file paths captured from a native Qt drop event."""
        try:
            self._pending_native_drops = [str(p) for p in (paths or []) if p]
        except Exception:
            self._pending_native_drops = []

    @pyqtSlot(result=str)
    def take_native_drops(self):
        """Return and clear paths captured from the native drop event."""
        paths = self._pending_native_drops
        self._pending_native_drops = []
        return json.dumps(paths)

    @pyqtSlot(str, result=str)
    def probe_file_tags(self, file_path):
        """Return file-level embedded tags (ffprobe) as JSON."""
        try:
            tags = probe_file_tags(file_path)
            return json.dumps(tags, default=str)
        except Exception as e:
            print(f"[Library] probe_file_tags failed: {e}")
            return "{}"

    @pyqtSlot(str, str, str, str, result=bool)
    def write_file_metadata(self, file_path, meta_json, mode="all", cover_path=""):
        """Write metadata to an arbitrary audio file without requiring a DB row."""
        try:
            from app.metadata import write_metadata_to_file
            from app.file_associations import AUDIO_EXTENSIONS as _AUDIO_EXTS
            path = Path(str(file_path or ""))
            if not path.is_file() or path.suffix.lower() not in _AUDIO_EXTS:
                return False
            meta = json.loads(meta_json or "{}")
            if not isinstance(meta, dict):
                return False
            return bool(write_metadata_to_file(
                str(path), meta, mode or "all", cover_path or ""
            ))
        except Exception as e:
            print(f"[Library] write_file_metadata failed: {e}")
            return False

    @pyqtSlot(str, result=str)
    def stage_cover_source(self, source):
        """Copy/download an image to a staging path for the metadata editor."""
        try:
            import hashlib
            import shutil
            import urllib.request
            from pathlib import Path
            source = str(source or "").strip()
            if not source:
                return ""
            folder = _CACHE_DIR / "metadata-covers"
            folder.mkdir(parents=True, exist_ok=True)
            if source.startswith(("http://", "https://")):
                if not _safe_cover_url(source):
                    return ""
                req = urllib.request.Request(
                    source, headers={"User-Agent": USER_AGENT, "Connection": "close"}
                )
                with urllib.request.urlopen(req, timeout=15) as resp:
                    content_type = str(resp.headers.get("Content-Type", "")).lower()
                    if "image" not in content_type and "octet-stream" not in content_type:
                        return ""
                    data = resp.read(20 * 1024 * 1024 + 1)
                if len(data) > 20 * 1024 * 1024:
                    return ""
                if "png" in content_type:
                    ext = ".png"
                elif "webp" in content_type:
                    ext = ".webp"
                elif "gif" in content_type:
                    ext = ".gif"
                else:
                    ext = ".jpg"
            else:
                src = Path(source)
                if not src.is_file():
                    return ""
                ext = src.suffix.lower()
                if ext not in {".jpg", ".jpeg", ".png", ".webp", ".gif"}:
                    return ""
                data = src.read_bytes()
            if not _is_image_bytes(data):
                return ""
            digest = hashlib.sha1(data).hexdigest()[:20]
            dest = folder / f"{digest}{ext}"
            if not dest.is_file():
                tmp = dest.with_name(dest.name + ".tmp")
                tmp.write_bytes(data)
                tmp.replace(dest)
            return str(dest)
        except Exception as e:
            print(f"[Library] stage_cover_source failed: {e}")
            return ""

    @pyqtSlot(result=str)
    def pick_cover_source(self):
        """Open a file picker for cover art without requiring a DB song."""
        try:
            from PyQt6.QtWidgets import QFileDialog
            path = QFileDialog.getOpenFileName(
                self.parent(), "Select Cover Image", "",
                "Images (*.jpg *.jpeg *.png *.gif *.webp)",
            )[0]
            return path or ""
        except Exception as e:
            print(f"[Library] pick_cover_source failed: {e}")
            return ""

    @pyqtSlot(int, str, result=bool)
    def write_song_metadata_to_file(self, song_id, mode="missing"):
        """Write a single song's DB metadata to its audio file via ffmpeg."""
        try:
            from app.metadata import write_metadata_to_file, _connect
            song = get_song(song_id)
            if not song:
                return False
            meta = {
                "artist": song.get("artist", ""),
                "album": song.get("album", ""),
                "title": song.get("title", ""),
                "genre": song.get("genre", ""),
                "year": song.get("year"),
                "track_num": song.get("track_num"),
                "bpm": song.get("bpm"),
                "key_signature": song.get("key_signature", ""),
                "other_tags": song.get("other_tags", ""),
            }
            cover = song.get("cover_art_path") or ""
            result = write_metadata_to_file(song["file_path"], meta, mode, cover)
            # Reset absent flag — user explicitly wrote metadata
            try:
                conn = _connect()
                conn.execute("UPDATE songs SET metadata_absent = 0 WHERE id = ?", (song_id,))
                conn.commit()
                conn.close()
            except Exception:
                pass
            return result
        except Exception as e:
            print(f"[Library] write_song_metadata_to_file failed: {e}")
            return False

    @pyqtSlot(int, str, result=bool)
    def write_song_cover_to_file(self, song_id, cover_path):
        """Write cover art to a song's audio file using a provided path (not DB)."""
        try:
            from app.metadata import write_metadata_to_file
            song = get_song(song_id)
            if not song:
                return False
            meta = {
                "artist": song.get("artist", ""),
                "album": song.get("album", ""),
                "title": song.get("title", ""),
                "genre": song.get("genre", ""),
                "year": song.get("year"),
                "track_num": song.get("track_num"),
                "bpm": song.get("bpm"),
                "key_signature": song.get("key_signature", ""),
                "other_tags": song.get("other_tags", ""),
            }
            return write_metadata_to_file(song["file_path"], meta, "all", cover_path)
        except Exception as e:
            print(f"[Library] write_song_cover_to_file failed: {e}")
            return False

    @pyqtSlot(int, result=str)
    def search_cover_art(self, song_id):
        """Search MusicBrainz for cover URLs. Returns JSON [{url, source}]."""
        try:
            from app.metadata import search_cover_art as _sca
            song = get_song(song_id)
            if not song:
                return "[]"
            artist = song.get("artist", "") or ""
            album = song.get("album", "") or ""
            if not artist or not album:
                return "[]"
            results = _sca(artist, album)
            return json.dumps(results)
        except Exception as e:
            print(f"[Library] search_cover_art failed: {e}")
            return "[]"

    @pyqtSlot(str, result=str)
    def search_images(self, query):
        """Search DuckDuckGo for cover art images. Returns JSON [{url, thumbnail}]."""
        try:
            from app.metadata import search_images as _sim
            results = _sim(query)
            return json.dumps(results)
        except Exception as e:
            print(f"[Library] search_images failed: {e}")
            return "[]"

    @pyqtSlot(int, str, bool, result=str)
    def download_cover_for_song(self, song_id, url, apply_to_album=False):
        """Download cover from URL, commit, update DB. Returns local path or empty string."""
        try:
            from app.metadata import download_and_commit_cover
            result = download_and_commit_cover(song_id, url, apply_to_album)
            return result or ""
        except Exception as e:
            print(f"[Library] download_cover_for_song failed: {e}")
            return ""

    @pyqtSlot(int, str, result=str)
    def download_cover_to_disk(self, song_id, url):
        """Download cover from URL to disk. Returns local path. Does NOT update DB."""
        try:
            from app.metadata import download_cover_to_disk as _dcd
            result = _dcd(song_id, url)
            return result or ""
        except Exception as e:
            print(f"[Library] download_cover_to_disk failed: {e}")
            return ""

    @pyqtSlot(int, result=str)
    def pick_cover_local(self, song_id):
        """Open native file picker, copy image. Returns new path or empty. Does NOT update DB."""
        try:
            from PyQt6.QtWidgets import QFileDialog
            p = QFileDialog.getOpenFileName(self.parent(), "Select Cover Image", "",
                                            "Images (*.jpg *.jpeg *.png *.gif *.webp)")[0]
            if not p:
                return ""
            import shutil
            from pathlib import Path
            song = get_song(song_id)
            if not song:
                return ""
            dest_dir = Path(song["file_path"]).parent
            dest_name = f"{song.get('artist','')}_{song.get('album','')}.jpg".replace("/", "_").replace(" ", "_")[:100]
            dest = str(dest_dir / dest_name)
            shutil.copy2(p, dest)
            return dest
        except Exception as e:
            print(f"[Library] pick_cover_local failed: {e}")
            return ""

    @pyqtSlot(int, str, result=int)
    def update_album_metadata(self, song_id, fields_json):
        """Apply genre/year/cover_art_path to all songs in same album. Returns count."""
        try:
            fields = json.loads(fields_json or "{}")
            return update_album_metadata(song_id, fields)
        except Exception as e:
            print(f"[Library] update_album_metadata failed: {e}")
            return 0

    @pyqtSlot(int, result=int)
    def get_album_song_count(self, song_id):
        """Return how many other songs share the same artist+album."""
        try:
            return get_album_song_count(song_id)
        except Exception as e:
            print(f"[Library] get_album_song_count failed: {e}")
            return 0

    # ── Album write state (polled by JS) ───────────────────────────────
    _album_write_state = {"running": False, "current": 0, "total": 0, "result": None}

    @pyqtSlot(result=str)
    def get_album_write_state(self):
        """Return JSON of the background album write progress."""
        return json.dumps(self._album_write_state)

    @pyqtSlot(int, str, result=int)
    def start_album_write(self, song_id, mode="missing"):
        """Kick off background album write. Returns total song count (0 if already busy)."""
        if self._album_write_state["running"]:
            return 0
        try:
            from app.metadata import write_metadata_to_file, _connect
            songs = get_album_songs(song_id)
            if not songs:
                return 0
            total = len(songs)
            self._album_write_state = {"running": True, "current": 0, "total": total, "result": None}

            def _write():
                try:
                    ok = True
                    for i, s in enumerate(songs):
                        meta = {
                            "artist": s.get("artist", ""),
                            "album": s.get("album", ""),
                            "title": s.get("title", ""),
                            "genre": s.get("genre", ""),
                            "year": s.get("year"),
                            "track_num": s.get("track_num"),
                        }
                        cover = s.get("cover_art_path") or ""
                        if not write_metadata_to_file(s["file_path"], meta, mode, cover):
                            ok = False
                        try:
                            conn = _connect()
                            conn.execute("UPDATE songs SET metadata_absent = 0 WHERE id = ?", (s["id"],))
                            conn.commit()
                            conn.close()
                        except Exception:
                            pass
                        self._album_write_state["current"] = i + 1
                    self._album_write_state["result"] = ok
                except Exception as e:
                    print(f"[Library] background album write failed: {e}")
                    self._album_write_state["result"] = False
                finally:
                    self._album_write_state["running"] = False

            threading.Thread(target=_write, daemon=True).start()
            return total
        except Exception as e:
            print(f"[Library] start_album_write failed: {e}")
            self._album_write_state["running"] = False
            return 0

    @pyqtSlot(result=str)
    def get_artists(self):
        """Return distinct artists as JSON [{artist, album_count, image_path}]."""
        try:
            hide_collaborations = bool(self._config_cache.get("hide_collaboration_artists", False))
            return json.dumps(get_artists(hide_collaborations), default=str)
        except Exception as e:
            print(f"[Library] get_artists failed: {e}")
            return "[]"

    @pyqtSlot(bool, result=str)
    def get_artists_with_missing_metadata(self, include_bpm):
        """Return artists that have at least one song with missing metadata."""
        try:
            from app.library import get_artists_with_missing_metadata as _gawm
            return json.dumps(_gawm(include_bpm), default=str)
        except Exception as e:
            print(f"[Library] get_artists_with_missing_metadata failed: {e}")
            return "[]"

    @pyqtSlot(str, result=str)
    def get_albums_by_artist(self, artist):
        """Return albums for an artist as JSON [{album, year, song_count, first_song_id}]."""
        try:
            albums = get_albums_by_artist(artist)
            return json.dumps(albums, default=str)
        except Exception as e:
            print(f"[Library] get_albums_by_artist failed: {e}")
            return "[]"

    @pyqtSlot(str, result=str)
    def get_songs_by_album(self, album):
        """Return all songs in an album as JSON."""
        try:
            from app.library import get_songs_by_album as _gsba
            return json.dumps(_gsba(album), default=str)
        except Exception as e:
            print(f"[Library] get_songs_by_album failed: {e}")
            return "[]"

    @pyqtSlot(int, str, result=bool)
    def write_album_cover_to_files(self, song_id, cover_path):
        """Write cover art to all songs in the same album using a provided path."""
        try:
            from app.metadata import write_metadata_to_file
            songs = get_album_songs(song_id)
            if not songs:
                return False
            ok = True
            for s in songs:
                meta = {
                    "artist": s.get("artist", ""),
                    "album": s.get("album", ""),
                    "title": s.get("title", ""),
                    "genre": s.get("genre", ""),
                    "year": s.get("year"),
                    "track_num": s.get("track_num"),
                    "bpm": s.get("bpm"),
                    "key_signature": s.get("key_signature", ""),
                    "other_tags": s.get("other_tags", ""),
                }
                if not write_metadata_to_file(s["file_path"], meta, "all", cover_path):
                    ok = False
            return ok
        except Exception as e:
            print(f"[Library] write_album_cover_to_files failed: {e}")
            return False

    @pyqtSlot(result=str)
    def get_all_albums(self):
        """Return all distinct albums across all artists as JSON."""
        try:
            return json.dumps(get_all_albums(), default=str)
        except Exception as e:
            print(f"[Library] get_all_albums failed: {e}")
            return "[]"
    @pyqtSlot(str, bool, result=str)
    def get_albums_by_artist_with_missing_metadata(self, artist, include_bpm):
        """Return albums for an artist that have at least one song with missing metadata."""
        try:
            from app.library import get_albums_by_artist_with_missing as _gabm
            return json.dumps(_gabm(artist, include_bpm), default=str)
        except Exception as e:
            print(f"[Library] get_albums_by_artist_with_missing_metadata failed: {e}")
            return "[]"

    @pyqtSlot(str, result=str)
    def get_album_metadata(self, album):
        """Return aggregated metadata for an album as JSON."""
        try:
            meta = get_album_metadata(album)
            return json.dumps(meta, default=str) if meta else "{}"
        except Exception as e:
            print(f"[Library] get_album_metadata failed: {e}")
            return "{}"

    @pyqtSlot(str, result=int)
    def get_album_artist_count(self, album):
        """Return number of distinct artists for an album."""
        try:
            return get_album_artist_count(album)
        except Exception as e:
            print(f"[Library] get_album_artist_count failed: {e}")
            return 0

    @pyqtSlot(str, result=str)
    def get_artist_bio(self, artist_name):
        """Return artist bio from cache. Returns JSON {annotation, source, image_path}."""
        try:
            from app.metadata import fetch_artist_data
            mbid = get_artist_mbid(artist_name)
            data = fetch_artist_data(artist_name, mbid or "")
            return json.dumps({
                "annotation": data.get("bio", ""),
                "source": data.get("source", ""),
                "image_path": data.get("image_path", ""),
            })
        except Exception as e:
            print(f"[Library] get_artist_bio failed: {e}")
            return "{}"

    @pyqtSlot(str, result=str)
    def get_artist_image(self, artist_name):
        """Return artist image path from cache. Returns JSON {image_path, source}."""
        try:
            from app.metadata import fetch_artist_data
            mbid = get_artist_mbid(artist_name)
            data = fetch_artist_data(artist_name, mbid or "")
            return json.dumps({
                "image_path": data.get("image_path", ""),
                "source": data.get("source", ""),
            })
        except Exception as e:
            print(f"[Library] get_artist_image failed: {e}")
            return "{}"

    @pyqtSlot(str, int, result=str)
    def get_top_songs_by_artist(self, artist_name, limit=5):
        """Return top songs for an artist by play count as JSON."""
        try:
            songs = get_top_songs_by_artist(artist_name, limit)
            return json.dumps(songs, default=str)
        except Exception as e:
            print(f"[Library] get_top_songs_by_artist failed: {e}")
            return "[]"

    @pyqtSlot(int, result=bool)
    def delete_library_song(self, song_id):
        """Delete a song by id."""
        try:
            return delete_song(song_id)
        except Exception as e:
            print(f"[Library] delete failed: {e}")
            return False

    @pyqtSlot(int, int)
    def set_song_rating(self, song_id, rating):
        """Set song rating (0=unrated, 1=thumbs down, 2=thumbs up)."""
        try:
            set_rating(song_id, rating)
        except Exception as e:
            print(f"[Library] set_rating failed: {e}")

    @pyqtSlot(int, str, result=str)
    def get_lyrics(self, song_id, source='local'):
        """Get cached lyrics content and format for a song (local or online cache).
        Returns JSON with {content, format}. Content is decompressed if stored as gzip."""
        try:
            content, fmt = get_lyrics(song_id, source)
            if not content:
                return ''
            # Decompress if stored as gzip
            if isinstance(content, bytes):
                import gzip
                try:
                    content = gzip.decompress(content).decode('utf-8')
                except Exception:
                    pass
            elif isinstance(content, str) and content.startswith('::base64::'):
                import base64, gzip
                try:
                    raw = base64.b64decode(content[10:])
                    content = gzip.decompress(raw).decode('utf-8')
                except Exception:
                    pass
            return json.dumps({'content': content, 'format': fmt}) if content else ''
        except Exception as e:
            print(f"[Library] get_lyrics failed: {e}")
            return ''

    @pyqtSlot(int, str, str, str)
    def save_lyrics(self, song_id, content, source='', fmt=''):
        """Save lyrics to the cache table. Overwrites any existing entry.
        Content can be plain text or base64-encoded compressed data."""
        try:
            # Handle base64-encoded compressed content
            if content and content.startswith('::base64::'):
                import base64
                decoded = base64.b64decode(content[10:])
            else:
                decoded = json.loads(content) if content else ''
            update_lyrics(song_id, decoded, source, fmt)
        except Exception as e:
            print(f"[Library] save_lyrics failed: {e}")

    @pyqtSlot(int, str)
    def set_last_source(self, song_id, key):
        """Save the user's last-selected lyrics source key for a song."""
        try:
            from app.library import set_last_source as _set
            _set(song_id, key)
        except Exception as e:
            print(f"[Bridge] set_last_source failed: {e}")

    @pyqtSlot(int, result=str)
    def get_last_source(self, song_id):
        """Get the user's last-selected lyrics source key for a song."""
        try:
            from app.library import get_last_source as _get
            return _get(song_id) or ''
        except Exception as e:
            print(f"[Bridge] get_last_source failed: {e}")
            return ''

    @pyqtSlot(int, str, result=str)
    def clear_lyrics_cache(self, song_id, source='online'):
        """Forget cached lyrics for one song/source and its last-source choice."""
        try:
            from app.library import clear_lyrics_cache as _clear
            return json.dumps({"ok": _clear(song_id, source or "online")})
        except Exception as e:
            print(f"[Bridge] clear_lyrics_cache failed: {e}")
            return json.dumps({"ok": False})

    @pyqtSlot(str, result=str)
    def get_lyrics_translation(self, song_id):
        """Return the cached line-aligned translation for a song."""
        try:
            from app.library import get_lyrics_translation as _get
            sid = int(song_id) if song_id and song_id.isdigit() else None
            content = _get(sid) if sid is not None else ""
            return json.dumps(content) if content else ''
        except Exception as e:
            print(f"[Bridge] get_lyrics_translation failed: {e}")
            return ''

    @pyqtSlot(str, result=str)
    def find_translation_for_audio(self, audio_path):
        """Find a translation sidecar next to the audio file. Returns its path."""
        try:
            from app.library import find_translation_for_audio as _find
            return json.dumps(_find(audio_path))
        except Exception as e:
            print(f"[Bridge] find_translation_for_audio failed: {e}")
            return '""'

    @pyqtSlot(str, str, result=str)
    def clear_lyrics_translation(self, song_id, audio_path):
        """Remove a song's cached translation (DB + sidecar file).

        Returns {"cleared": bool} — True if anything was actually removed.
        """
        try:
            from app.library import (
                clear_lyrics_translation as _clear,
                delete_translation_sidecar as _del_sidecar,
                get_song_by_path as _song_by_path,
            )
            cleared_db = False
            sid = int(song_id) if song_id and song_id.isdigit() else None
            if sid is None and audio_path:
                # Editor loads may not have a song id handy — resolve it from
                # the audio path so the DB cache is still cleared.
                song = _song_by_path(audio_path)
                if song and song.get("id"):
                    sid = song.get("id")
            if sid is not None:
                cleared_db = _clear(sid)
            cleared_sidecar = False
            if audio_path:
                cleared_sidecar = _del_sidecar(audio_path)
            return json.dumps({"cleared": bool(cleared_db or cleared_sidecar)})
        except Exception as e:
            print(f"[Bridge] clear_lyrics_translation failed: {e}")
            return json.dumps({"cleared": False})

    @pyqtSlot(str, result=str)
    def get_lyrics_translation_visible(self, song_id):
        """Return the per-song "show translation" flag (-1 unset, 0 off, 1 on)."""
        try:
            from app.library import get_lyrics_translation_visible as _get
            if song_id and song_id.isdigit():
                return json.dumps({"visible": _get(int(song_id))})
            return json.dumps({"visible": -1})
        except Exception as e:
            print(f"[Bridge] get_lyrics_translation_visible failed: {e}")
            return json.dumps({"visible": -1})

    @pyqtSlot(str, str, result=str)
    def set_lyrics_translation_visible(self, song_id, visible):
        """Store the per-song "show translation" flag (1 = on, 0 = off)."""
        try:
            from app.library import set_lyrics_translation_visible as _set
            if song_id and song_id.isdigit():
                _set(int(song_id), int(visible or 0))
            return json.dumps({"ok": True})
        except Exception as e:
            print(f"[Bridge] set_lyrics_translation_visible failed: {e}")
            return json.dumps({"ok": False})

    @pyqtSlot(str, result=str)
    def set_all_lyrics_translation_visible(self, visible):
        """Apply the "show translation" flag to every song (1 = on, 0 = off)."""
        try:
            from app.library import set_all_lyrics_translation_visible as _set_all
            updated = _set_all(int(visible or 0))
            return json.dumps({"ok": True, "updated": updated})
        except Exception as e:
            print(f"[Bridge] set_all_lyrics_translation_visible failed: {e}")
            return json.dumps({"ok": False, "updated": 0})

    @pyqtSlot(str, str, str, str)
    def save_lyrics_translation(self, song_id, content, sidecar_path, format_content):
        """Cache the line-aligned translation and write the sidecar file
        (format_content is already wrapped in the parent's format)."""
        try:
            from app.library import save_lyrics_translation as _save, write_translation_sidecar
            decoded = json.loads(content) if content else ''
            sid = int(song_id) if song_id and song_id.isdigit() else None
            if sid is not None:
                _save(sid, decoded)
            if sidecar_path:
                try:
                    write_translation_sidecar(sidecar_path, format_content or '')
                except Exception as e:
                    print(f"[Bridge] write translation sidecar failed: {e}")
        except Exception as e:
            print(f"[Bridge] save_lyrics_translation failed: {e}")

    @pyqtSlot(result=str)
    def export_lyrics(self):
        """Export cached online lyrics to sidecar files alongside music files."""
        try:
            return json.dumps(export_cached_lyrics())
        except Exception as e:
            print(f"[Library] export_lyrics failed: {e}")
            return '{"total":0,"exported":0,"skipped":0}'

    @pyqtSlot(result=int)
    def count_unexported_lyrics(self):
        """Count cached lyrics that don't have a local lyrics file yet."""
        try:
            return count_unexported_lyrics()
        except Exception as e:
            print(f"[Library] count_unexported_lyrics failed: {e}")
            return 0

    @pyqtSlot(int)
    def clear_play_count(self, song_id):
        """Reset play count and last_played for a song."""
        from app.library import _connect
        conn = _connect()
        try:
            conn.execute("UPDATE songs SET play_count = 0, last_played = NULL WHERE id = ?", (song_id,))
            conn.commit()
        finally:
            conn.close()

    @pyqtSlot(int, bool)
    def set_song_exclude_smart_dj(self, song_id, exclude):
        """Mark a song as excluded (or not) from Smart DJ recommendations.
        Excluded songs are never picked by get_smart_dj()."""
        try:
            set_exclude_from_smart_dj(song_id, bool(exclude))
        except Exception as e:
            print(f"[Library] set_exclude_from_smart_dj failed: {e}")

    @pyqtSlot(str, str, str, bool, result=str)
    def search_metadata(self, artist: str, album: str, title: str, is_album: bool) -> str:
        """Search MusicBrainz for metadata. Returns JSON list of result dicts."""
        try:
            from app.metadata import search_metadata as _search_meta
            results = _search_meta(artist, album, title, is_album)
            return json.dumps(results or [])
        except Exception as e:
            print(f"[Metadata] search_metadata failed: {e}")
            return "[]"

    @pyqtSlot(str, result=str)
    def get_release_group_genres(self, mbid: str) -> str:
        """Fetch genres and tags for a release-group MBID. Returns JSON {genres, tags}."""
        try:
            from app.metadata import get_release_group_genres as _get_rg
            result = _get_rg(mbid)
            return json.dumps(result)
        except Exception as e:
            print(f"[Metadata] get_release_group_genres failed: {e}")
            return json.dumps({"genres": "", "tags": ""})

    @pyqtSlot(int, bool)
    def set_song_favorite(self, song_id, favorite):
        """Toggle favorite status."""
        try:
            set_favorite(song_id, favorite)
        except Exception as e:
            print(f"[Library] set_favorite failed: {e}")

    @pyqtSlot(int)
    def record_song_play(self, song_id):
        """Increment play count and update last_played."""
        try:
            record_play(song_id)
        except Exception as e:
            print(f"[Library] record_play failed: {e}")

    @pyqtSlot(result=int)
    def get_song_count(self):
        """Return total number of songs in library."""
        try:
            return get_song_count()
        except Exception as e:
            print(f"[Library] get_song_count failed: {e}")
            return 0

    @pyqtSlot(result=str)
    def get_home_banner(self):
        """Return 20 songs: 50% recently played + 50% least played (no thumbs-down), randomly shuffled."""
        try:
            songs = get_home_banner()
            return json.dumps(songs, default=str)
        except Exception as e:
            print(f"[Library] get_home_banner failed: {e}")
            return "[]"

    @pyqtSlot(result=str)
    def get_home_stats(self):
        """Return library stats for home page."""
        try:
            stats = get_home_stats()
            return json.dumps(stats)
        except Exception as e:
            print(f"[Library] get_home_stats failed: {e}")
            return "{}"

    @pyqtSlot(result=str)
    def get_most_played(self):
        """Return most played songs for the home page scroller."""
        try:
            songs = get_most_played()
            return json.dumps(songs, default=str)
        except Exception as e:
            print(f"[Library] get_most_played failed: {e}")
            return "[]"

    @pyqtSlot(result=str)
    def get_recently_played(self):
        """Return recently played songs for the home page."""
        try:
            from app.library import get_recently_played
            songs = get_recently_played()
            return json.dumps(songs, default=str)
        except Exception as e:
            print(f"[Library] get_recently_played failed: {e}")
            return "[]"

    @pyqtSlot(result=str)
    def get_random_songs(self):
        """Return all songs in random order for the Explore section."""
        try:
            from app.library import get_random_songs
            songs = get_random_songs()
            return json.dumps(songs, default=str)
        except Exception as e:
            print(f"[Library] get_random_songs failed: {e}")
            return "[]"

    @pyqtSlot(result=str)
    def get_favorite_songs(self):
        """Return liked songs (rating=2) in random order."""
        try:
            from app.library import get_favorite_songs
            songs = get_favorite_songs()
            return json.dumps(songs, default=str)
        except Exception as e:
            print(f"[Library] get_favorite_songs failed: {e}")
            return "[]"

    @pyqtSlot(result=str)
    def get_rediscover_songs(self):
        """Return dormant songs that had a strong burst of listening."""
        try:
            from app.library import get_rediscover_songs
            songs = get_rediscover_songs()
            return json.dumps(songs, default=str)
        except Exception as e:
            print(f"[Library] get_rediscover_songs failed: {e}")
            return "[]"

    # ── Playlists ──

    @pyqtSlot(result=str)
    def get_playlists(self):
        try:
            return json.dumps(get_playlists(), default=str)
        except Exception as e:
            print(f"[Library] get_playlists failed: {e}")
            return "[]"

    @pyqtSlot(str, str, result=int)
    def create_playlist(self, name, color=""):
        try:
            return create_playlist(name, color)
        except Exception as e:
            print(f"[Library] create_playlist failed: {e}")
            return 0

    @pyqtSlot(int, str)
    def rename_playlist(self, playlist_id, name):
        try:
            rename_playlist(playlist_id, name)
        except Exception as e:
            print(f"[Library] rename_playlist failed: {e}")

    @pyqtSlot(int, str)
    def set_playlist_color(self, playlist_id, color):
        try:
            set_playlist_color(playlist_id, color)
        except Exception as e:
            print(f"[Library] set_playlist_color failed: {e}")

    @pyqtSlot(int)
    def delete_playlist(self, playlist_id):
        try:
            delete_playlist(playlist_id)
        except Exception as e:
            print(f"[Library] delete_playlist failed: {e}")

    @pyqtSlot(str, result=bool)
    def reorder_playlists(self, ordered_ids_json):
        try:
            reorder_playlists(json.loads(ordered_ids_json or "[]"))
            return True
        except Exception as e:
            print(f"[Library] reorder_playlists failed: {e}")
            return False

    @pyqtSlot(int, result=str)
    def get_playlist_songs(self, playlist_id):
        try:
            return json.dumps(get_playlist_songs(playlist_id), default=str)
        except Exception as e:
            print(f"[Library] get_playlist_songs failed: {e}")
            return "[]"

    @pyqtSlot(int, int, result=bool)
    def add_song_to_playlist(self, playlist_id, song_id):
        try:
            return add_song_to_playlist(playlist_id, song_id)
        except Exception as e:
            print(f"[Library] add_song_to_playlist failed: {e}")
            return False

    @pyqtSlot(int, int)
    def remove_song_from_playlist(self, playlist_id, song_id):
        try:
            remove_song_from_playlist(playlist_id, song_id)
        except Exception as e:
            print(f"[Library] remove_song_from_playlist failed: {e}")

    @pyqtSlot(int, str, result=bool)
    def reorder_playlist(self, playlist_id, ordered_song_ids_json):
        try:
            reorder_playlist(playlist_id, json.loads(ordered_song_ids_json or "[]"))
            return True
        except Exception as e:
            print(f"[Library] reorder_playlist failed: {e}")
            return False

    @pyqtSlot(int, result=str)
    def pick_playlist_cover(self, playlist_id):
        """Open a native file picker, copy the image into the app's
        playlist-covers dir, store the path, and return it."""
        try:
            from PyQt6.QtWidgets import QFileDialog
            p = QFileDialog.getOpenFileName(
                self.parent(), "Select Playlist Cover", "",
                "Images (*.jpg *.jpeg *.png *.gif *.webp)",
            )[0]
            if not p:
                return ""
            import shutil
            from pathlib import Path
            cover_dir = _PLAYLIST_COVERS_DIR
            cover_dir.mkdir(parents=True, exist_ok=True)
            dest = cover_dir / f"playlist_{playlist_id}.jpg"
            shutil.copy2(p, dest)
            set_playlist_cover(playlist_id, str(dest))
            return str(dest)
        except Exception as e:
            print(f"[Library] pick_playlist_cover failed: {e}")
            return ""

    @pyqtSlot(int, str)
    def set_playlist_cover(self, playlist_id, path):
        try:
            set_playlist_cover(playlist_id, path)
        except Exception as e:
            print(f"[Library] set_playlist_cover failed: {e}")

    @pyqtSlot(int, str, result=str)
    def save_playlist_cover(self, playlist_id, source):
        """Download/copy a URL or local image into the playlist-covers dir
        and store it as the playlist cover. Returns the stored path."""
        try:
            return save_playlist_cover(playlist_id, source)
        except Exception as e:
            print(f"[Library] save_playlist_cover failed: {e}")
            return ""

    @pyqtSlot(int)
    def clear_playlist_cover(self, playlist_id):
        try:
            set_playlist_cover(playlist_id, "")
        except Exception as e:
            print(f"[Library] clear_playlist_cover failed: {e}")

    @pyqtSlot(int, str, result=str)
    def get_smart_dj(self, seed_id, exclude_json="[]"):
        """Return Smart DJ recommendations for a seed song."""
        try:
            exclude = json.loads(exclude_json or "[]")
            songs = get_smart_dj(seed_id, exclude, 30)
            return json.dumps(songs, default=str)
        except Exception as e:
            print(f"[Library] get_smart_dj failed: {e}")
            return "[]"

    @pyqtSlot(result=str)
    def get_genre_moods(self):
        """Return genres ordered by play-count weight."""
        try:
            from app.library import get_genre_moods as _fn
            return json.dumps(_fn(), default=str)
        except Exception as e:
            print(f"[Library] get_genre_moods failed: {e}")
            return "[]"

    @pyqtSlot(result=str)
    def get_genre_moods_detailed(self):
        """Return genres with similar genres for the Moods section."""
        try:
            from app.library import get_genre_moods_detailed as _fn
            return json.dumps(_fn(), default=str)
        except Exception as e:
            print(f"[Library] get_genre_moods_detailed failed: {e}")
            return "[]"

    @pyqtSlot(str, result=str)
    def get_genre_songs(self, genre):
        """Return songs in a genre with play_count > 0, ordered by play_count."""
        try:
            from app.library import get_genre_songs as _fn
            return json.dumps(_fn(genre), default=str)
        except Exception as e:
            print(f"[Library] get_genre_songs failed: {e}")
            return "[]"

    @pyqtSlot(str, str, int, result=str)
    def get_smart_dj_by_genre(self, genre, exclude_json="[]", limit=30):
        """Return genre-weighted Smart DJ recommendations."""
        try:
            exclude = json.loads(exclude_json or "[]")
            from app.library import get_smart_dj_by_genre as _fn
            return json.dumps(_fn(genre, exclude, limit), default=str)
        except Exception as e:
            print(f"[Library] get_smart_dj_by_genre failed: {e}")
            return "[]"

    def _on_import_done(self, result_json):
        """Called when a background folder import completes."""
        self.progress.emit("Import complete")
        self.player_event.emit("library_import_done", {"result": result_json})
        # Purge songs that no longer belong to any managed folder
        try:
            roots = self._config_cache.get("library_folders", [])
            if roots:
                from app.library import purge_orphaned_songs
                purge_orphaned_songs(roots)
        except Exception as e:
            print(f"[Library] orphan purge failed: {e}")

    @pyqtSlot(str)
    def import_folder(self, json_args):
        """Scan a folder for audio files in a background thread.
        json_args: JSON string with {path, scope, detect_features, min_duration}.
        scope: 'none' (just add), 'fast' or 'full' (queue for metadata/genre/
        artist-image lookup). detect_features: also queue for BPM/key detection.
        Emits 'library_import_done' when complete."""
        try:
            args = json.loads(json_args)
            folder_path = args["path"]
            scope = str(args.get("scope", "none") or "none").lower()
            if scope not in ("none", "fast", "full"):
                scope = "none"
            detect_features = str(args.get("detect_features", "false")).lower() in ("true", "1", "yes")
            min_dur = int(args.get("min_duration", 0) or 0)
            from app.library import import_folder as _import
            if not hasattr(self, '_import_workers'):
                self._import_workers = []
            def _do_import(path=folder_path, sc=scope, df=detect_features, md=min_dur):
                return _import(path, sc, df, md)
            worker = _Worker(_do_import, f"Importing {folder_path}")
            worker.result_ready.connect(self._on_import_done)
            worker.error.connect(lambda msg: self.error.emit(f"Import failed: {msg}"))
            worker.progress.connect(self.progress.emit)
            self._import_workers.append(worker)
            worker.start()
        except Exception as e:
            print(f"[Library] import_folder failed: {e}")

    @pyqtSlot(result=str)
    def pick_folder(self):
        """Open a native folder picker dialog and return the selected path."""
        try:
            # Find the main window to use as parent
            from PyQt6.QtWidgets import QApplication
            parent = QApplication.activeWindow()
            folder = QFileDialog.getExistingDirectory(
                parent,
                "Select Music Folder",
                str(Path.home()),
            )
            return folder
        except Exception as e:
            print(f"[Library] pick_folder failed: {e}")
            return ""

    @pyqtSlot(result=str)
    def get_library_folders(self):
        """Return a JSON array of {folder, count, total_duration_ms} for each
        distinct directory in the library."""
        try:
            from app.library import get_library_folders as _glf
            return json.dumps(_glf())
        except Exception as e:
            print(f"[Library] get_library_folders failed: {e}")
            return "[]"

    @pyqtSlot(result=str)
    def get_system_fonts(self):
        """Return a JSON array of available system font family names."""
        try:
            families = QFontDatabase.families()
            return json.dumps(families)
        except Exception as e:
            print(f"[Library] get_system_fonts failed: {e}")
            return "[]"

    @pyqtSlot(str, result=int)
    def remove_folder_songs(self, folder_path):
        """Delete all songs under folder_path. Returns the number of deleted rows."""
        try:
            from app.library import remove_folder_songs as _rfs
            return _rfs(folder_path)
        except Exception as e:
            print(f"[Library] remove_folder_songs failed: {e}")
            return 0

    @pyqtSlot(result=str)
    def get_album_art_setting(self):
        """Return the album art storage setting from config ('true' or 'false')."""
        try:
            return "true" if self._config_cache.get("album_art_alongside", False) else "false"
        except Exception:
            return "false"

    @pyqtSlot(str)
    def set_album_art_setting(self, setting):
        """Set album art storage: 'true' = alongside music, 'false' = app data folder."""
        new_alongside = str(setting).lower() in ("true", "1", "yes")
        old_alongside = self._config_cache.get("album_art_alongside", False)
        self._config_cache["album_art_alongside"] = new_alongside
        if self._config_save_timer.isActive():
            self._config_save_timer.stop()
        self._config_save_timer.start()
        if hasattr(self, '_enhancement_worker') and self._enhancement_worker:
            self._enhancement_worker.set_album_art_mode(
                new_alongside,
                self._config_cache.get("album_art_custom_path", "")
            )
        # Migrate existing covers if the setting actually changed
        if new_alongside != old_alongside:
            try:
                from app.metadata import migrate_cover_storage
                result = migrate_cover_storage(new_alongside)
                print(f"[Library] Cover migration: {result}", flush=True)
            except Exception as e:
                print(f"[Library] Cover migration failed: {e}", flush=True)

    @pyqtSlot(str)
    def set_album_art_custom_path(self, path):
        """Set a custom folder for album art downloads."""
        self._config_cache["album_art_custom_path"] = str(path)
        self._config_cache["album_art_alongside"] = False
        if self._config_save_timer.isActive():
            self._config_save_timer.stop()
        self._config_save_timer.start()
        if hasattr(self, '_enhancement_worker') and self._enhancement_worker:
            self._enhancement_worker.set_album_art_mode(False, str(path))

    @pyqtSlot(result=str)
    def get_album_art_custom_path(self):
        try:
            return self._config_cache.get("album_art_custom_path", "") or ""
        except Exception:
            return ""

    @pyqtSlot(str)
    def write_metadata_to_files(self, mode):
        """Write enhanced metadata back to audio files in a background thread.

        mode: 'missing' = only fields empty in the file, 'all' = overwrite everything.
        """
        try:
            from app.metadata import batch_write_metadata, _connect as _mc
            if not hasattr(self, '_import_workers'):
                self._import_workers = []
            worker = _Worker(batch_write_metadata, "Writing metadata", mode)
            worker.result_ready.connect(lambda r: self.progress.emit(f"Metadata written: {r}"))
            worker.error.connect(lambda msg: self.error.emit(f"Metadata write failed: {msg}"))
            self._import_workers.append(worker)
            worker.start()
            # Reset absent flags for all songs that were written
            try:
                conn = _mc()
                conn.execute("UPDATE songs SET metadata_absent = 0 WHERE metadata_absent = 1")
                conn.commit()
                conn.close()
            except Exception:
                pass
        except Exception as e:
            print(f"[Metadata] write_metadata_to_files failed: {e}")

    @pyqtSlot(result=str)
    def queue_pending_songs(self):
        """Kick off an Intelligent Scan in a background thread.
        Returns JSON immediately with a job_id. The actual scan runs in
        ScanWorker. JS polls get_scan_status(job_id) for progress."""
        import uuid as _uuid
        job_id = _uuid.uuid4().hex
        skip_absent = bool(self._config_cache.get("metadata_skip_absent", True))
        worker = ScanWorker(job_id, mode="intelligent",
                            check_bpm_key=False, skip_absent=skip_absent,
                            fetch_artist_images=False)
        worker.progress.connect(self._on_scan_progress)
        worker.finished_with_stats.connect(self._on_scan_finished)
        self._scan_workers[job_id] = worker
        worker.start()
        return json.dumps({"job_id": job_id, "status": "started"})

    @pyqtSlot(result=str)
    def start_file_tag_scan(self):
        """Start file-tags-only scan. Imports tags from audio files to DB."""
        import uuid as _uuid
        job_id = _uuid.uuid4().hex
        worker = ScanWorker(job_id, mode="filetags",
                            check_bpm_key=False, skip_absent=False,
                            fetch_artist_images=False)
        worker.progress.connect(self._on_scan_progress)
        worker.finished_with_stats.connect(self._on_scan_finished)
        self._scan_workers[job_id] = worker
        worker.start()
        return json.dumps({"job_id": job_id, "status": "started"})

    @pyqtSlot(result=str)
    def start_bpm_key_scan(self):
        """Start BPM/key detection scan for songs missing this data."""
        import uuid as _uuid
        job_id = _uuid.uuid4().hex
        worker = _BpmKeyWorker(job_id)
        worker.progress.connect(self._on_scan_progress)
        worker.finished_with_stats.connect(self._on_scan_finished)
        self._scan_workers[job_id] = worker
        worker.start()
        return json.dumps({"job_id": job_id, "status": "started"})

    @pyqtSlot(result=str)
    def start_artist_image_scan(self):
        """Start artist image fetch scan."""
        import uuid as _uuid
        job_id = _uuid.uuid4().hex
        worker = _ArtistImageWorker(job_id)
        worker.progress.connect(self._on_scan_progress)
        worker.finished_with_stats.connect(self._on_scan_finished)
        worker.artist_image_updated.connect(self._emit_artist_image_updated)
        self._scan_workers[job_id] = worker
        worker.start()
        return json.dumps({"job_id": job_id, "status": "started"})

    def _emit_artist_image_updated(self, artist: str, image_path: str) -> None:
        """Notify the frontend that an artist's image was refreshed so an
        already-open artist detail page can update its banner."""
        self.player_event.emit("artist_image_updated", {"artist": artist, "image_path": image_path})

    # ── Unified Lookup (fast / full) ────────────────────────────────
    # The standalone BPM/key, artist-image and genre-enrichment scans were
    # folded into this one lookup: both scopes run BPM/key detection, genre
    # fill, and artist-image fetching. scope='fast' skips the per-song online
    # fallback for songs that have an album (album-level data suffices);
    # scope='full' adds the per-song fallback for stragglers.

    _calibrated_secs = None  # per-song BPM+key seconds, cached for the session

    def _calibrated_bpm_key_seconds(self) -> float:
        """Measure per-song BPM/key analysis time on the bundled test file.
        Runs the real pipeline twice (the first warms module imports); caches
        the warm reading. Falls back to a conservative default if the test
        file is missing."""
        if WebBridge._calibrated_secs is not None:
            return WebBridge._calibrated_secs
        result = 0.25
        try:
            from app.library import _detect_bpm, _detect_key
            from app.audio_calibration import test_audio_path
            path = test_audio_path()
            if path is not None:
                _detect_bpm(path)
                _detect_key(path)  # warm up (imports soundfile/numpy)
                t0 = time.time()
                _detect_bpm(path)
                _detect_key(path)
                dt = time.time() - t0
                if 0.01 < dt < 60:
                    result = dt
        except Exception as e:
            print(f"[Library] BPM/key calibration failed: {e}")
        WebBridge._calibrated_secs = result
        return result

    @pyqtSlot(str, result=str)
    def start_lookup_scan(self, scope):
        """Start a metadata lookup scan. scope: 'fast' or 'full'."""
        import uuid as _uuid
        job_id = _uuid.uuid4().hex
        skip_absent = bool(self._config_cache.get("metadata_skip_absent", True))
        worker = ScanWorker(job_id, mode="intelligent",
                            check_bpm_key=True, skip_absent=skip_absent,
                            fetch_artist_images=True, scope=scope)
        worker.progress.connect(self._on_scan_progress)
        worker.finished_with_stats.connect(self._on_scan_finished)
        self._scan_workers[job_id] = worker
        worker.start()
        return json.dumps({"job_id": job_id, "status": "started"})

    @pyqtSlot(result=str)
    def get_bpm_key_estimate(self):
        """Return the BPM/key portion estimate for a lookup scan:
        {seconds_per_song, songs, total_seconds}. songs = tracks missing BPM/key."""
        try:
            from app.library import _connect as _lc
            conn = _lc()
            try:
                row = conn.execute(
                    "SELECT COUNT(*) AS c FROM songs WHERE file_path != '' "
                    "AND (bpm IS NULL OR bpm = 0 "
                    "OR key_signature IS NULL OR TRIM(key_signature) = '')"
                ).fetchone()
                count = int(row["c"]) if row else 0
            finally:
                conn.close()
            per = self._calibrated_bpm_key_seconds()
            return json.dumps({"seconds_per_song": round(per, 3), "songs": count,
                               "total_seconds": round(per * count, 1)})
        except Exception as e:
            print(f"[Library] get_bpm_key_estimate failed: {e}")
            return json.dumps({"seconds_per_song": 0.25, "songs": 0, "total_seconds": 0})

    @pyqtSlot(str, result=int)
    def count_audio_files(self, folder_path):
        """Count audio files under a folder (for the import time estimate)."""
        try:
            from app.library import AUDIO_EXTENSIONS
            root = Path(folder_path)
            if not root.is_dir():
                return 0
            n = 0
            for dirpath, _dirs, files in os.walk(root):
                for fn in files:
                    if Path(fn).suffix.lower() in AUDIO_EXTENSIONS:
                        n += 1
            return n
        except Exception:
            return 0

    @pyqtSlot(str, result=str)
    def start_genre_enrichment(self, scope):
        """Start genre merge scan. scope='all' or 'smart'."""
        import uuid as _uuid
        from app.metadata import add_to_queue, _connect as _meta_connect

        job_id = _uuid.uuid4().hex

        # Populate the queue with songs matching the scope
        conn = _meta_connect()
        try:
            if scope == "smart":
                rows = conn.execute(
                    "SELECT id FROM songs "
                    "WHERE file_path != '' AND "
                    "(genre IS NULL OR TRIM(genre) = '' OR "
                    "TRIM(genre) NOT LIKE '%,%,%' AND TRIM(genre) NOT LIKE '%,%,%,%')"
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT id FROM songs WHERE file_path != ''"
                ).fetchall()
        finally:
            conn.close()

        queued = 0
        for row in rows:
            add_to_queue(row["id"], purpose="genre")
            queued += 1

        print(f"[GenreEnrichment] Queued {queued} songs for genre enrichment (scope={scope})")

        worker = _GenreEnrichmentWorker(job_id, scope=scope)
        worker.progress.connect(self._on_scan_progress)
        worker.finished_with_stats.connect(self._on_scan_finished)
        self._scan_workers[job_id] = worker
        worker.start()
        return json.dumps({"job_id": job_id, "status": "started"})

    @pyqtSlot()
    def enable_queue_detect_features(self):
        """Set detect_features=1 on all pending and processing queue entries."""
        try:
            from app.metadata import _connect
            conn = _connect()
            try:
                cur = conn.execute(
                    "UPDATE enhancement_queue SET detect_features=1 WHERE status IN ('pending', 'processing')"
                )
                conn.commit()
                print(f"[Library] enable_queue_detect_features: updated {cur.rowcount} queue entries")
            finally:
                conn.close()
        except Exception as e:
            print(f"[Library] enable_queue_detect_features failed: {e}")

    @pyqtSlot()
    def enable_queue_fetch_artist_images(self):
        """Set fetch_artist_images=1 on all pending and processing queue entries."""
        try:
            from app.metadata import _connect
            conn = _connect()
            try:
                cur = conn.execute(
                    "UPDATE enhancement_queue SET fetch_artist_images=1 WHERE status IN ('pending', 'processing')"
                )
                conn.commit()
                print(f"[Library] enable_queue_fetch_artist_images: updated {cur.rowcount} queue entries")
            finally:
                conn.close()
        except Exception as e:
            print(f"[Library] enable_queue_fetch_artist_images failed: {e}")

    @pyqtSlot(result=str)
    def queue_all_songs(self):
        """Force Full Scan: kicks off a ScanWorker that queues every song.
        The bpm/key detection checkbox is still honored."""
        import uuid as _uuid
        try:
            check_bpm = bool(self._config_cache.get("library_detect_features", True))
        except Exception:
            check_bpm = True
        try:
            fetch_images = bool(self._config_cache.get("fetch_artist_images", True))
        except Exception:
            fetch_images = True
        job_id = _uuid.uuid4().hex
        worker = ScanWorker(job_id, mode="force", check_bpm_key=check_bpm,
                            fetch_artist_images=fetch_images)
        worker.progress.connect(self._on_scan_progress)
        worker.finished_with_stats.connect(self._on_scan_finished)
        self._scan_workers[job_id] = worker
        worker.start()
        print(f"[Library] queue_all_songs: started job {job_id} (bpm_key={check_bpm}, fetch_images={fetch_images})")
        return json.dumps({"job_id": job_id, "status": "started"})

    @pyqtSlot(result=int)
    def get_absent_metadata_count(self):
        """Return the number of songs marked metadata_absent that still have
        missing online fields. Used for the 'Skip N songs' label."""
        try:
            from app.library import count_absent_metadata_songs
            return int(count_absent_metadata_songs())
        except Exception as e:
            print(f"[Library] get_absent_metadata_count failed: {e}")
            return 0

    @pyqtSlot(str, result=str)
    def get_scan_status(self, job_id):
        """Return the current snapshot of a scan job."""
        worker = self._scan_workers.get(job_id)
        if not worker:
            return json.dumps({"done": True, "unknown": True})
        return json.dumps(worker.snapshot())

    @pyqtSlot(bool, result=int)
    def get_missing_metadata_count(self, check_bpm_key):
        """Return the number of songs with at least one missing field that
        requires an external lookup. Excludes track_num (filename-only).
        Always counts ALL missing songs regardless of skip_absent setting."""
        try:
            return int(count_songs_needing_online_lookup(bool(check_bpm_key), skip_absent=False))
        except Exception as e:
            print(f"[Library] get_missing_metadata_count failed: {e}")
            return 0

    @pyqtSlot(result=str)
    def get_missing_by_field(self):
        """Return JSON dict of field names to missing song counts.
        Always counts ALL missing songs regardless of skip_absent setting."""
        try:
            from app.library import count_missing_by_field
            return json.dumps(count_missing_by_field(skip_absent=False))
        except Exception as e:
            print(f"[Library] get_missing_by_field failed: {e}")
            return "{}"

    @pyqtSlot(result=str)
    def purge_missing_files(self):
        """Walk the library, delete rows whose files no longer exist."""
        try:
            return json.dumps(purge_missing_files())
        except Exception as e:
            print(f"[Library] purge_missing_files failed: {e}")
            return json.dumps({"purged": 0, "scanned": 0, "error": str(e)})

    def _on_scan_finished(self, stats: dict):
        """Forward scan results to JS. Cleans up the worker reference."""
        job_id = stats.get("job_id", "")
        if job_id in self._scan_workers:
            # Keep the worker around for a moment so JS can still poll the
            # final snapshot, then drop it.
            w = self._scan_workers.pop(job_id, None)
            if w is not None:
                w.deleteLater()
        try:
            self.player_event.emit("scan_finished", stats)
        except Exception:
            pass
        # Refresh the count of songs that still need metadata after the scan
        # (will be lower than before the scan, since we just filled some in).
        try:
            new_count = count_songs_needing_online_lookup(
                bool(self._config_cache.get("library_detect_features", True)),
                skip_absent=bool(self._config_cache.get("metadata_skip_absent", True)),
            )
            self.player_event.emit("missing_metadata_count", {"count": new_count})
        except Exception:
            pass

    def _on_scan_progress(self, current, total, filename):
        """Forward scan progress to JS so the global bar shows accurate counts."""
        print(f"[Progress] SCAN: {current}/{total} - {filename}")
        self.player_event.emit("scan_progress", {
            "current": current,
            "total": total,
            "status": f"Scanning {current}/{total} songs...",
        })

    def attach_enhancement_worker(self, worker):
        """Wire up an EnhancementWorker for metadata progress events."""
        self._enhancement_worker = worker
        worker.progress.connect(self._on_enhancement_progress)
        worker.cover_conflicts.connect(self._on_cover_conflicts)
        worker.metadata_absent_changed.connect(self._on_metadata_absent_changed)

    def _on_enhancement_progress(self, current, total, status):
        print(f"[Progress] ENHANCE: {current}/{total} - {status}")
        self.player_event.emit("enhancement_progress", {
            "current": current,
            "total": total,
            "status": status,
        })
        # NOTE: do NOT also self.progress.emit(status) here — the
        # bridge.progress signal is the auto-time pipeline's progress
        # channel, and the EnhancementWorker is always running in the
        # background. Emitting "done" (when its queue is empty) on this
        # signal leaks into the auto-time modal as a phantom "done" line
        # in the status detail. The player_event above is the only path
        # the enhancement worker should use.

    def _on_cover_conflicts(self, conflicts):
        """Forward cover art conflicts to JS."""
        self.player_event.emit("cover_art_conflicts", {"conflicts": conflicts})

    def _on_metadata_absent_changed(self):
        """Notify JS that the absent metadata count has changed."""
        try:
            from app.library import count_absent_metadata_songs
            count = int(count_absent_metadata_songs())
            self.player_event.emit("metadata_absent_changed", {"count": count})
        except Exception:
            pass

    @pyqtSlot(str, str)
    def resolve_cover_conflict(self, dir_path, choice):
        """Resolve a cover art conflict using the user's choice.
        choice: 'first', 'second', or 'both'"""
        try:
            from app.metadata import resolve_cover_conflict as _resolve
            alongside = bool(self._config_cache.get("album_art_alongside", False))
            _resolve(dir_path, choice, alongside=alongside)
        except Exception as e:
            print(f"[Metadata] resolve_cover_conflict failed: {e}")

    # ── Window Control ──

    @pyqtSlot()
    def toggle_fullscreen(self):
        from PyQt6.QtWidgets import QApplication
        window = QApplication.activeWindow()
        if window and window.isFullScreen():
            window.showNormal()
        else:
            window.showFullScreen()

    @pyqtSlot(result=bool)
    def is_fullscreen(self):
        from PyQt6.QtWidgets import QApplication
        window = QApplication.activeWindow()
        return window.isFullScreen() if window else False

    @pyqtSlot(result=str)
    def clipboard_read_text(self):
        try:
            from PyQt6.QtWidgets import QApplication
            return QApplication.clipboard().text() or ""
        except Exception as e:
            print(f"[Bridge] clipboard_read_text failed: {e}")
            return ""

    @pyqtSlot(str)
    def clipboard_write_text(self, text):
        try:
            from PyQt6.QtWidgets import QApplication
            QApplication.clipboard().setText(text or "")
        except Exception as e:
            print(f"[Bridge] clipboard_write_text failed: {e}")

    # ── Audio Playback ──

    # ── Audio Playback (thin pass-throughs to AudioService) ──

    def _audio(self) -> AudioService:
        if self._audio_service is None:
            raise RuntimeError("AudioService not attached to bridge")
        return self._audio_service

    # ── CD playback ──

    def _cd_player_service(self):
        if not hasattr(self, "_cd_svc"):
            from app.cd.player import CDPlayer
            self._cd_svc = CDPlayer(http_port=self._http_port)
            self._cd_svc.state_changed.connect(
                lambda state: self.cd_player_state.emit(str(state))
            )
            self._cd_svc.track_changed.connect(
                lambda payload: self.cd_track_changed.emit(json.dumps(payload))
            )
            self._cd_svc.position_changed.connect(
                lambda pos, dur: self.cd_position_changed.emit(
                    json.dumps({"position_ms": int(pos), "duration_ms": int(dur)})
                )
            )
            self._cd_svc.volume_changed.connect(
                lambda volume: self.cd_volume_changed.emit(float(volume))
            )
            self._cd_svc.error.connect(
                lambda message: self.cd_player_error.emit(str(message))
            )
            self._cd_svc.finished.connect(self._on_cd_finished)
            try:
                gains = self._config_cache.get("eq_gains")
                enabled = bool(self._config_cache.get("eq_enabled", False))
                if isinstance(gains, list) and len(gains) == 10:
                    self._cd_svc.set_eq_gains(gains)
                self._cd_svc.set_eq_enabled(enabled)
            except Exception as eq_exc:
                print(f"[Bridge] CD EQ restore failed: {eq_exc}")
        return self._cd_svc

    def _pause_music_for_cd(self):
        try:
            state = self._audio().state
            self._cd_was_playing = state == "playing"
            if self._cd_was_playing:
                self._audio().pause()
        except Exception as e:
            print(f"[Bridge] pause music for CD failed: {e}")
            self._cd_was_playing = False

    def _restore_music_after_cd(self):
        was_playing = self._cd_was_playing
        self._cd_was_playing = False
        if not was_playing:
            return
        try:
            self._audio().play()
        except Exception as e:
            print(f"[Bridge] resume music after CD failed: {e}")

    def _stop_cd(self, restore_music=True):
        if hasattr(self, "_cd_svc") and self._cd_svc.is_active:
            try:
                self._cd_svc.stop()
            except Exception as e:
                print(f"[Bridge] stop CD failed: {e}")
        if restore_music:
            self._restore_music_after_cd()
        else:
            self._cd_was_playing = False

    def _on_cd_finished(self):
        self._restore_music_after_cd()
        self.active_mode_changed.emit("none")

    @pyqtSlot(str, int, str, str, result=bool)
    def cd_play(self, device, index, tracks_json, meta_json):
        """Play an audio CD track. tracks_json/meta_json come from the UI's
        current TOC/MusicBrainz state so playback does not re-probe the disc."""
        try:
            device = str(device or "")
            if not cd_detect.is_drive_device(device):
                return False
            tracks = json.loads(tracks_json or "[]")
            if not isinstance(tracks, list) or not tracks:
                return False
            try:
                meta = json.loads(meta_json or "{}")
            except Exception:
                meta = {}
            if not isinstance(meta, dict):
                meta = {}

            # CD playback owns the audio output: stop radio/audiobooks.
            try:
                if hasattr(self, "_radio_svc") and self._radio_svc.is_active:
                    self._radio_svc.stop()
            except Exception:
                pass
            try:
                if hasattr(self, "_audiobook_svc") and self._audiobook_svc.is_active:
                    self._audiobook_svc.stop()
            except Exception:
                pass

            svc = self._cd_player_service()
            already_active = svc.is_active
            if not already_active:
                self._pause_music_for_cd()
            volume = None
            try:
                tapered = float(self._audio().volume)
                volume = tapered * tapered
            except Exception:
                pass
            ok = svc.play(str(device or ""), int(index), tracks, meta, volume)
            if not ok and not already_active:
                self._restore_music_after_cd()
            return bool(ok)
        except Exception as e:
            print(f"[Bridge] cd_play failed: {e}")
            return False

    @pyqtSlot(int, str, result=bool)
    def cd_play_files(self, index, tracks_json):
        """Play a mounted MP3-CD file queue through the CD player."""
        try:
            tracks = json.loads(tracks_json or "[]")
            if not isinstance(tracks, list) or not tracks:
                return False
            tracks = [t for t in tracks if isinstance(t, dict) and t.get("file_path")]
            if not tracks:
                return False
            try:
                if hasattr(self, "_radio_svc") and self._radio_svc.is_active:
                    self._radio_svc.stop()
            except Exception:
                pass
            try:
                if hasattr(self, "_audiobook_svc") and self._audiobook_svc.is_active:
                    self._audiobook_svc.stop()
            except Exception:
                pass
            svc = self._cd_player_service()
            already_active = svc.is_active
            if not already_active:
                self._pause_music_for_cd()
            volume = None
            try:
                tapered = float(self._audio().volume)
                volume = tapered * tapered
            except Exception:
                pass
            ok = svc.play_files(tracks, int(index), True, volume)
            if not ok and not already_active:
                self._restore_music_after_cd()
            return bool(ok)
        except Exception as e:
            print(f"[Bridge] cd_play_files failed: {e}")
            return False

    @pyqtSlot(int, result=bool)
    def cd_play_file_index(self, index):
        try:
            return bool(self._cd_player_service().play_file_index(int(index)))
        except Exception as e:
            print(f"[Bridge] cd_play_file_index failed: {e}")
            return False

    @pyqtSlot(str, int, result=bool)
    def cd_reorder_files(self, tracks_json, index):
        try:
            tracks = json.loads(tracks_json or "[]")
            if not isinstance(tracks, list) or not tracks:
                return False
            return bool(self._cd_player_service().reorder_files(tracks, int(index)))
        except Exception as e:
            print(f"[Bridge] cd_reorder_files failed: {e}")
            return False

    @pyqtSlot(str, int, result=bool)
    def cd_reorder_tracks(self, tracks_json, index):
        try:
            tracks = json.loads(tracks_json or "[]")
            if not isinstance(tracks, list) or not tracks:
                return False
            return bool(self._cd_player_service().reorder_tracks(tracks, int(index)))
        except Exception as e:
            print(f"[Bridge] cd_reorder_tracks failed: {e}")
            return False

    @pyqtSlot(str, result=bool)
    def cd_update_file_covers(self, covers_json):
        try:
            covers = json.loads(covers_json or "{}")
            if not isinstance(covers, dict):
                return False
            self._cd_player_service().update_file_covers(covers)
            return True
        except Exception as e:
            print(f"[Bridge] cd_update_file_covers failed: {e}")
            return False

    @pyqtSlot()
    def cd_pause(self):
        try:
            self._cd_player_service().pause()
        except Exception as e:
            print(f"[Bridge] cd_pause failed: {e}")

    @pyqtSlot()
    def cd_resume(self):
        try:
            self._cd_player_service().resume()
        except Exception as e:
            print(f"[Bridge] cd_resume failed: {e}")

    @pyqtSlot()
    def cd_stop(self):
        try:
            self._stop_cd(restore_music=True)
            self.active_mode_changed.emit("none")
        except Exception as e:
            print(f"[Bridge] cd_stop failed: {e}")

    @pyqtSlot()
    def cd_next(self):
        try:
            self._cd_player_service().next()
        except Exception as e:
            print(f"[Bridge] cd_next failed: {e}")

    @pyqtSlot()
    def cd_prev(self):
        try:
            self._cd_player_service().prev()
        except Exception as e:
            print(f"[Bridge] cd_prev failed: {e}")

    @pyqtSlot(int)
    def cd_seek(self, position_ms):
        try:
            self._cd_player_service().seek(int(position_ms))
        except Exception as e:
            print(f"[Bridge] cd_seek failed: {e}")

    @pyqtSlot(float)
    def cd_set_volume(self, volume):
        try:
            linear = max(0.0, min(1.0, float(volume)))
            self._cd_player_service().set_volume(linear)
            tapered = linear ** 0.5
            self._audio().set_volume(tapered)
            svc = self._radio_service()
            if svc.is_active:
                svc.set_volume(tapered)
        except Exception as e:
            print(f"[Bridge] cd_set_volume failed: {e}")

    @pyqtSlot(str)
    def cd_set_repeat(self, mode):
        try:
            self._cd_player_service().set_repeat(str(mode or "off"))
        except Exception as e:
            print(f"[Bridge] cd_set_repeat failed: {e}")

    @pyqtSlot(bool)
    def cd_set_shuffle(self, enabled):
        try:
            self._cd_player_service().set_shuffle(bool(enabled))
        except Exception as e:
            print(f"[Bridge] cd_set_shuffle failed: {e}")

    @pyqtSlot(str)
    def cd_set_meta(self, meta_json):
        """Pass a newly-arrived MusicBrainz result into the active CD player."""
        try:
            if hasattr(self, "_cd_svc") and self._cd_svc.is_active:
                meta = json.loads(meta_json or "{}")
                if isinstance(meta, dict):
                    self._cd_svc.set_meta(meta)
        except Exception as e:
            print(f"[Bridge] cd_set_meta failed: {e}")

    @pyqtSlot(str, str, result=str)
    def cd_backup_estimate(self, selection_json, options_json):
        """Return projected backup size/volume count for the selection."""
        try:
            from app.cd.backup import estimate
            selection = json.loads(selection_json or "[]")
            options = json.loads(options_json or "{}")
            if not isinstance(selection, list) or not isinstance(options, dict):
                return json.dumps({"ok": False, "error": "Invalid selection."})
            return json.dumps(estimate(selection, options))
        except Exception as e:
            print(f"[CD] cd_backup_estimate failed: {e}")
            return json.dumps({"ok": False, "error": str(e)})

    @pyqtSlot(str, str, result=bool)
    def cd_backup_start(self, selection_json, options_json):
        """Create data-backup ISO volumes in a background thread."""
        if self._cd_backup_active:
            return False
        try:
            selection = json.loads(selection_json or "[]")
            options = json.loads(options_json or "{}")
        except Exception as e:
            print(f"[Bridge] cd_backup_start parse failed: {e}")
            return False
        if not isinstance(selection, list) or not isinstance(options, dict):
            return False
        cancel = threading.Event()
        self._cd_backup_cancel = cancel
        self._cd_backup_active = True
        job = "backup"

        def _progress(info):
            try:
                self.cd_progress.emit(job, json.dumps(info))
            except Exception:
                pass

        def _log(line):
            try:
                self.cd_log.emit(job, str(line))
            except Exception:
                pass

        def _run():
            try:
                from app.cd.backup import CancelledError, backup
                result = backup(selection, options, cancel, _progress, _log)
                self.cd_done.emit(job, json.dumps(result))
            except CancelledError:
                self.cd_done.emit(job, json.dumps({"ok": False, "cancelled": True}))
            except Exception as e:
                print(f"[Bridge] cd_backup failed: {e}")
                self.cd_error.emit(job, str(e))
            finally:
                self._cd_backup_active = False
                self._cd_backup_cancel = None

        threading.Thread(target=_run, daemon=True, name="cd-backup").start()
        return True

    @pyqtSlot(str)
    def cd_backup_cancel(self, job):
        if str(job or "backup") not in ("backup", "burn", ""):
            return
        cancel = self._cd_backup_cancel
        if cancel is not None:
            print("[CD] backup cancel requested")
            cancel.set()

    @pyqtSlot(str, result=str)
    def cd_burn_images(self, output_dir):
        """List ISO images available for optical burning."""
        try:
            from app.cd.burn import list_images
            return json.dumps(list_images(output_dir))
        except Exception as e:
            print(f"[CD] cd_burn_images failed: {e}")
            return json.dumps([])

    @pyqtSlot(str, result=str)
    def cd_burn_media(self, device):
        """Return blank/capacity information for the selected drive."""
        try:
            from app.cd.burn import media_info
            return json.dumps(media_info(device))
        except Exception as e:
            print(f"[CD] cd_burn_media failed: {e}")
            return json.dumps({"ok": False, "error": str(e)})

    @pyqtSlot(str, result=bool)
    def cd_burn_start(self, options_json):
        """Burn an ISO image in a background thread."""
        if self._cd_backup_active or self._cd_burn_active:
            return False
        try:
            options = json.loads(options_json or "{}")
        except Exception as e:
            print(f"[Bridge] cd_burn_start parse failed: {e}")
            return False
        if not isinstance(options, dict):
            return False
        self._cd_burn_active = True
        self._prepare_burn_drive(str(options.get("device") or ""))
        cancel = threading.Event()
        self._cd_backup_cancel = cancel
        job = "burn"

        def _progress(info):
            try:
                self.cd_progress.emit(job, json.dumps(info))
            except Exception:
                pass

        def _log(line):
            try:
                self.cd_log.emit(job, str(line))
            except Exception:
                pass

        def _run():
            try:
                from app.cd.burn import burn
                result = burn(options.get("image", ""), options, cancel, _progress, _log)
                self.cd_done.emit(job, json.dumps(result))
            except Exception as e:
                print(f"[Bridge] cd_burn failed: {e}")
                self.cd_error.emit(job, str(e))
            finally:
                self._cd_burn_active = False
                self._cd_backup_cancel = None

        threading.Thread(target=_run, daemon=True, name="cd-burn").start()
        return True

    @pyqtSlot(str, str, result=bool)
    def cd_burn_backup_start(self, selection_json, options_json):
        """Create Music Backup ISOs and burn them in one operation."""
        if self._cd_backup_active or self._cd_burn_active:
            return False
        try:
            selection = json.loads(selection_json or "[]")
            options = json.loads(options_json or "{}")
        except Exception as e:
            print(f"[Bridge] cd_burn_backup_start parse failed: {e}")
            return False
        if not isinstance(selection, list) or not isinstance(options, dict):
            return False
        self._cd_burn_active = True
        self._prepare_burn_drive(str(options.get("device") or ""))
        cancel = threading.Event()
        continue_event = threading.Event()
        self._cd_backup_cancel = cancel
        self._cd_burn_continue = continue_event
        job = "burn"

        def _progress(info):
            try:
                self.cd_progress.emit(job, json.dumps(info))
            except Exception:
                pass

        def _log(line):
            try:
                self.cd_log.emit(job, str(line))
            except Exception:
                pass

        def _run():
            try:
                from app.cd.burn import burn_backup
                result = burn_backup(selection, options, cancel, continue_event,
                                     _progress, _log)
                self.cd_done.emit(job, json.dumps(result))
            except Exception as e:
                print(f"[Bridge] cd_burn_backup failed: {e}")
                self.cd_error.emit(job, str(e))
            finally:
                self._cd_burn_active = False
                self._cd_backup_cancel = None
                self._cd_burn_continue = None

        threading.Thread(target=_run, daemon=True, name="cd-burn-backup").start()
        return True

    @pyqtSlot()
    def cd_burn_continue(self):
        event = self._cd_burn_continue
        if event is not None:
            event.set()

    def _cancel_active_data_scan(self) -> None:
        with self._cd_data_scan_lock:
            cancel = self._cd_data_scan_cancel
            thread = self._cd_data_scan_thread
        if cancel is not None:
            cancel.set()
        if thread is not None and thread.is_alive():
            try:
                thread.join(timeout=6.0)
            except Exception:
                pass
        with self._cd_data_scan_lock:
            self._cd_data_scan_thread = None
            self._cd_data_scan_cancel = None

    def _prepare_burn_drive(self, device: str) -> None:
        """Release playback/scans/mounts before handing the drive to the burner."""
        device = str(device or "")
        if not device:
            return
        try:
            self._cancel_active_data_scan()
            for _ in range(30):
                with self._cd_restore_lock:
                    if not self._cd_restore_active:
                        break
                time.sleep(0.1)
            with self._cd_probe_lock:
                self._stop_cd(restore_music=False)
                try:
                    from app.cd.data_disc import unmount_disc
                    if not unmount_disc(device):
                        print(f"[Bridge] drive still mounted before burn: {device}")
                    time.sleep(0.3)
                except Exception:
                    pass
        except Exception as e:
            print(f"[Bridge] prepare burn drive failed: {e}")

    def _start_media_probe(self, kind: str, device: str) -> None:
        if self._cd_burn_active or self._cd_backup_active or self._cd_audio_burn_active:
            return
        def _run():
            try:
                self._prepare_burn_drive(device)
                if kind == "audio":
                    from app.cd.audio_burn import media_info
                else:
                    from app.cd.burn import media_info
                with self._cd_probe_lock:
                    result = media_info(device)
            except Exception as e:
                result = {"ok": False, "error": str(e)}
            try:
                self.cd_media_info.emit(kind, device, json.dumps(result))
            except Exception:
                pass
        threading.Thread(target=_run, daemon=True, name=f"cd-media-{kind}").start()

    @pyqtSlot(str)
    def cd_probe_audio_media(self, device):
        self._start_media_probe("audio", str(device or ""))

    @pyqtSlot(str)
    def cd_probe_burn_media(self, device):
        self._start_media_probe("burn", str(device or ""))

    @pyqtSlot(str, result=str)
    def cd_audio_media(self, device):
        """Return blank/capacity information for audio-CD burning."""
        try:
            from app.cd.audio_burn import media_info
            return json.dumps(media_info(device))
        except Exception as e:
            print(f"[CD] cd_audio_media failed: {e}")
            return json.dumps({"ok": False, "error": str(e)})

    @pyqtSlot(str, result=bool)
    def cd_audio_burn_start(self, options_json):
        """Burn an audio CD in a background thread."""
        if self._cd_backup_active or self._cd_burn_active or self._cd_audio_burn_active:
            return False
        try:
            options = json.loads(options_json or "{}")
        except Exception as e:
            print(f"[Bridge] cd_audio_burn_start parse failed: {e}")
            return False
        if not isinstance(options, dict):
            return False
        tracks = options.get("tracks")
        if not isinstance(tracks, list):
            return False
        options.setdefault("text_write", bool(self._config_cache.get("cd_text_write", True)))
        self._cd_audio_burn_active = True
        self._prepare_burn_drive(str(options.get("device") or ""))
        cancel = threading.Event()
        self._cd_audio_burn_cancel = cancel
        job = "audio-burn"

        def _progress(info):
            try:
                self.cd_progress.emit(job, json.dumps(info))
            except Exception:
                pass

        def _log(line):
            try:
                self.cd_log.emit(job, str(line))
            except Exception:
                pass

        def _run():
            try:
                if str(options.get("mode") or "audio") == "mp3":
                    from app.cd.mp3_cd import burn
                else:
                    from app.cd.audio_burn import burn
                result = burn(tracks, options, cancel, _progress, _log)
                self.cd_done.emit(job, json.dumps(result))
            except Exception as e:
                print(f"[Bridge] cd_audio_burn failed: {e}")
                self.cd_error.emit(job, str(e))
            finally:
                self._cd_audio_burn_active = False
                self._cd_audio_burn_cancel = None

        threading.Thread(target=_run, daemon=True, name="cd-audio-burn").start()
        return True

    @pyqtSlot()
    def cd_audio_burn_cancel(self):
        cancel = self._cd_audio_burn_cancel
        if cancel is not None:
            print("[CD] audio burn cancel requested")
            cancel.set()

    @pyqtSlot(str, str, str, str, result=bool)
    def cd_save_metadata(self, disc_id, device, tracks_json, metadata_json):
        """Persist user-edited disc metadata locally (never to the CD)."""
        disc_id = str(disc_id or "").strip()
        device = str(device or "").strip()
        if not disc_id:
            return False
        try:
            tracks = json.loads(tracks_json or "[]")
            metadata = json.loads(metadata_json or "{}")
        except Exception as exc:
            print(f"[Bridge] cd_save_metadata parse failed: {exc}")
            return False
        if not isinstance(tracks, list) or not isinstance(metadata, dict):
            return False

        def _run():
            fingerprint = ""
            try:
                if device:
                    from app.cd.overrides import audio_fingerprint
                    fingerprint = audio_fingerprint(device, tracks)
                from app.cd.overrides import save_override
                ok = save_override(disc_id, fingerprint, metadata)
                self.cd_metadata_saved.emit(json.dumps({
                    "ok": bool(ok),
                    "disc_id": disc_id,
                    "fingerprint": fingerprint,
                    "error": "" if ok else "Could not save metadata cache.",
                }))
            except Exception as exc:
                print(f"[Bridge] cd_save_metadata failed: {exc}")
                self.cd_metadata_saved.emit(json.dumps({
                    "ok": False, "disc_id": disc_id,
                    "fingerprint": fingerprint, "error": str(exc),
                }))

        threading.Thread(target=_run, daemon=True, name="cd-save-metadata").start()
        return True

    @pyqtSlot(str, str, str, result=bool)
    def cd_rip(self, device, tracks_json, options_json):
        """Rip selected TOC tracks in a background thread."""
        if self._cd_rip_active:
            return False
        try:
            device = str(device or "")
            if not cd_detect.is_drive_device(device):
                return False
            tracks = json.loads(tracks_json or "[]")
            if not isinstance(tracks, list) or not tracks:
                return False
            try:
                options = json.loads(options_json or "{}")
            except Exception:
                options = {}
            if not isinstance(options, dict):
                options = {}
        except Exception as e:
            print(f"[Bridge] cd_rip parse failed: {e}")
            return False

        # Ripping needs exclusive use of the drive.
        self._stop_cd(restore_music=True)
        cancel = threading.Event()
        self._cd_rip_cancel = cancel
        self._cd_rip_active = True
        job = "rip"
        eject = bool(options.get("eject", self._config_cache.get("cd_rip_eject", True)))

        def _progress(info):
            try:
                self.cd_progress.emit(job, json.dumps(info))
            except Exception:
                pass

        def _log(line):
            try:
                self.cd_log.emit(job, str(line))
            except Exception:
                pass

        def _run():
            try:
                from app.cd.rip import CancelledError, rip_tracks
                result = rip_tracks(
                    device,
                    tracks,
                    options,
                    config=self._config_cache,
                    cancel_event=cancel,
                    progress=_progress,
                    log=_log,
                )
                if eject and not cancel.is_set() and result.get("ok"):
                    try:
                        _log("Ejecting disk…")
                        result["eject"] = cd_detect.eject_drive(device)
                    except Exception as e:
                        result["eject"] = {"ok": False, "error": str(e)}
                self.cd_done.emit(job, json.dumps(result))
                if result.get("added"):
                    self.player_event.emit("library_import_done", {})
            except CancelledError:
                self.cd_done.emit(job, json.dumps({"ok": False, "cancelled": True}))
            except Exception as e:
                print(f"[Bridge] cd_rip failed: {e}")
                self.cd_error.emit(job, str(e))
            finally:
                self._cd_rip_active = False
                self._cd_rip_cancel = None

        threading.Thread(target=_run, daemon=True, name="cd-rip").start()
        return True

    @pyqtSlot(str)
    def cd_rip_cancel(self, job):
        """Cancel the active rip job."""
        if str(job or "rip") not in ("rip", ""):
            return
        cancel = self._cd_rip_cancel
        if cancel is not None:
            print("[CD] rip cancel requested")
            cancel.set()

    @pyqtSlot(str, bool, bool)
    def load_audio(self, file_path, auto_play=True, editor_mode=False):
        try:
            self._stop_cd(restore_music=False)
            self._audio().load_track(file_path, auto_play=auto_play, editor_mode=editor_mode)
        except Exception as e:
            print(f"[Bridge] load_audio failed: {e}")

    @pyqtSlot(str, bool, bool, int)
    def load_audio_chapter(self, file_path, auto_play=True, editor_mode=False, chapter_start_ms=-1):
        try:
            self._stop_cd(restore_music=False)
            self._audio().load_track(file_path, auto_play=auto_play, editor_mode=editor_mode, chapter_start_ms=chapter_start_ms)
        except Exception as e:
            print(f"[Bridge] load_audio_chapter failed: {e}")

    @pyqtSlot(str)
    def preload_standby(self, file_path):
        try:
            self._audio().preload_standby(file_path)
        except Exception as e:
            print(f"[Bridge] preload_standby failed: {e}")

    @pyqtSlot()
    def play(self):
        try:
            self._stop_cd(restore_music=False)
            self._audio().play()
        except Exception as e:
            print(f"[Bridge] play failed: {e}")

    @pyqtSlot(bool, str)
    def set_editor_mode(self, enabled: bool, file_path: str = ""):
        try:
            self._audio().set_editor_mode(enabled, file_path)
        except Exception as e:
            print(f"[Bridge] set_editor_mode failed: {e}")

    @pyqtSlot()
    def pause(self):
        try:
            self._audio().pause()
        except Exception as e:
            print(f"[Bridge] pause failed: {e}")

    @pyqtSlot()
    def stop(self):
        try:
            self._stop_cd(restore_music=False)
            self._audio().stop()
        except Exception as e:
            print(f"[Bridge] stop failed: {e}")

    @pyqtSlot(int)
    def seek(self, position_ms):
        try:
            self._audio().seek(position_ms)
        except Exception as e:
            print(f"[Bridge] seek failed: {e}")

    @pyqtSlot(float)
    def set_volume(self, volume):
        try:
            self._audio().set_volume(volume)
        except Exception as e:
            print(f"[Bridge] set_volume failed: {e}")
        try:
            svc = self._radio_service()
            if svc.is_active:
                svc.set_volume(volume)
        except Exception:
            pass

    @pyqtSlot(float)
    def set_speed(self, speed):
        try:
            self._audio().set_speed(speed)
        except Exception as e:
            print(f"[Bridge] set_speed failed: {e}")

    @pyqtSlot(float)
    def set_crossfade_seconds(self, seconds):
        try:
            self._audio().set_crossfade_seconds(seconds)
        except Exception as e:
            print(f"[Bridge] set_crossfade_seconds failed: {e}")

    # ── Sleep / Wake alarms ──

    @pyqtSlot(result=str)
    def get_alarms(self):
        """Return all sleep + wake alarm entries as JSON."""
        import json as _json
        try:
            data = {
                "sleep": self._audio().get_sleep_entries(),
                "wake": self._wake_service().get_wake_entries(),
            }
            return _json.dumps(data)
        except Exception as e:
            print(f"[Bridge] get_alarms failed: {e}")
            return '{"sleep": [], "wake": []}'

    @pyqtSlot(str, str)
    def upsert_alarm(self, kind, entry_json):
        """Create or update an alarm entry. kind = 'sleep' | 'wake'."""
        try:
            entry = json.loads(entry_json)
            if kind == "wake":
                self._wake_service().upsert_wake_entry(entry)
            else:
                self._audio().upsert_sleep_entry(entry)
        except Exception as e:
            print(f"[Bridge] upsert_alarm failed: {e}")

    @pyqtSlot(str, str, bool)
    def set_alarm_armed(self, kind, alarm_id, armed):
        try:
            if kind == "wake":
                self._wake_service().set_wake_armed(alarm_id, armed)
            else:
                self._audio().set_sleep_armed(alarm_id, armed)
        except Exception as e:
            print(f"[Bridge] set_alarm_armed failed: {e}")

    @pyqtSlot(str, str)
    def delete_alarm(self, kind, alarm_id):
        try:
            if kind == "wake":
                self._wake_service().delete_wake_entry(alarm_id)
            else:
                self._audio().delete_sleep_entry(alarm_id)
        except Exception as e:
            print(f"[Bridge] delete_alarm failed: {e}")

    @pyqtSlot(str)
    def dismiss_wake_alarm(self, action: str = "dismiss"):
        """Dismiss the active wake alarm.

        action:
          silence        -> stop the playback source (queue -> stop music, radio -> stop)
          dismiss_window -> close the popup, keep the source playing
          dismiss        -> custom song: stop the one-off (and resume music if set)
        """
        try:
            entry = getattr(self, "_wake_active_entry", None) or {}
            stype = entry.get("source_type", "queue")
            if action == "silence":
                if stype == "radio":
                    try:
                        if hasattr(self, "_radio_svc"):
                            self._radio_svc.stop()
                    except Exception:
                        pass
                else:
                    try:
                        self._audio().stop()
                    except Exception:
                        pass
            elif action == "dismiss":
                self._wake_service().dismiss()
                resume = bool(entry.get("resume_music")) and \
                    bool(getattr(self, "_pre_wake_music", False))
                if resume:
                    try:
                        self._audio().play()
                    except Exception:
                        pass
            # 'dismiss_window': nothing - the source keeps playing.
            self._wake_active_entry = None
            self._pre_wake_music = False
            self.player_event.emit("wake_dismissed", {})
        except Exception as e:
            print(f"[Bridge] dismiss_wake_alarm failed: {e}")

    @pyqtSlot(str, str, float, int, bool)
    def preview_wake(self, source_type, source_data, volume, fade_ms=0, loop=False):
        """Preview a wake source on the dedicated mpv at the given volume.
        Pauses current music (resumed on stop) so the level check is faithful."""
        try:
            try:
                audio = self._audio()
            except Exception:
                audio = None
            self._preview_was_playing = bool(audio and audio.state == "playing")
            if audio:
                try:
                    audio.pause()
                except Exception as e:
                    print(f"[Bridge] preview: pause music failed: {e}")
            self._stop_aux_audio()
            entry = {"source_type": source_type, "source_data": source_data or ""}
            path = self._resolve_wake_source(entry)
            self._wake_service().preview(path, max(0.0, min(1.0, float(volume))), int(fade_ms), bool(loop))
        except Exception as e:
            print(f"[Bridge] preview_wake failed: {e}")

    @pyqtSlot(float)
    def set_wake_preview_volume(self, volume):
        """Live volume update for an active wake preview."""
        try:
            self._wake_service().set_preview_volume(float(volume))
        except Exception as e:
            print(f"[Bridge] set_wake_preview_volume failed: {e}")

    @pyqtSlot()
    def stop_wake_preview(self):
        """Stop the preview and resume music if it was playing beforehand."""
        try:
            self._wake_service().stop_preview()
            if getattr(self, "_preview_was_playing", False):
                try:
                    self._audio().play()
                except Exception as e:
                    print(f"[Bridge] preview: resume music failed: {e}")
            self._preview_was_playing = False
        except Exception as e:
            print(f"[Bridge] stop_wake_preview failed: {e}")

    def has_active_alarms(self) -> bool:
        """True when any sleep or wake alarm is currently armed."""
        try:
            if self._audio_service and any(
                e.get("armed") for e in self._audio_service.get_sleep_entries()
            ):
                return True
            if getattr(self, "_wake_svc", None) and any(
                e.get("armed") for e in self._wake_svc.get_wake_entries()
            ):
                return True
        except Exception:
            pass
        return False

    @pyqtSlot(bool)
    def set_editor_dirty(self, dirty):
        """Track whether the lyrics editor has unsaved work (JS keeps the
        source of truth in S.dirty; this mirrors it for the close guard)."""
        self._editor_dirty = bool(dirty)

    def editor_has_unsaved_work(self) -> bool:
        """True when the lyrics editor has edits that haven't been saved or
        exported (used by the native closeEvent to warn before closing)."""
        return bool(getattr(self, "_editor_dirty", False))

    @pyqtSlot()
    def confirm_app_close(self):
        """Called from JS when the user confirms exiting despite active alarms."""
        try:
            from app.main import _app_window
            if _app_window is not None:
                _app_window.confirm_close()
        except Exception as e:
            print(f"[Bridge] confirm_app_close failed: {e}")

    def _wake_service(self):
        if not hasattr(self, "_wake_svc"):
            from app.wake_service import WakeService
            self._wake_svc = WakeService()
            self._wake_svc.wake_fired.connect(self._on_wake_fired)
            self._wake_svc.alarms_changed.connect(self._save_alarm_entries)
            self._wake_svc.load_wake_entries(self._config_cache.get("wake_entries", []))
        return self._wake_svc

    def _save_alarm_entries(self):
        """Persist sleep + wake entries to config and notify the frontend."""
        try:
            self._config_cache["sleep_entries"] = self._audio().get_sleep_entries()
            self._config_cache["wake_entries"] = self._wake_service().get_wake_entries()
            self._flush_config()
            self.player_event.emit("alarms_changed", {})
        except Exception as e:
            print(f"[Bridge] _save_alarm_entries failed: {e}")

    def _resolve_wake_source(self, entry: dict) -> str:
        """Resolve the wake alarm's source to a playable path."""
        stype = entry.get("source_type", "queue")
        sdata = entry.get("source_data", "")
        if stype == "queue":
            path = getattr(self._audio(), "_track_path", None) or ""
            if not path:
                from app.library import get_random_song_path
                path = get_random_song_path()
            return path
        if stype in ("radio", "song"):
            return sdata or ""
        return ""

    def _stop_aux_audio(self):
        """Stop radio + audiobook (separate mpv instances)."""
        try:
            if hasattr(self, "_radio_svc") and self._radio_svc.is_active:
                self._radio_svc.stop()
        except Exception as e:
            print(f"[Bridge] wake: radio stop failed: {e}")
        try:
            if hasattr(self, "_audiobook_svc") and self._audiobook_svc.is_active:
                self._audiobook_svc.stop()
        except Exception as e:
            print(f"[Bridge] wake: audiobook stop failed: {e}")

    def _on_wake_fired(self, entry_json: str) -> None:
        """A wake alarm fired. Behavior depends on the source:
          queue/radio -> resume the real player/radio (no wake mpv)
          song       -> pause music, play the one-off on the wake mpv."""
        try:
            entry = json.loads(entry_json)
        except Exception:
            entry = {}
        self._wake_active_entry = entry
        self._pre_wake_music = False
        fade_ms = int(entry.get("fade_ms", 0) or 0)
        volume = float(entry.get("volume", 0.5) or 0.5)
        stype = entry.get("source_type", "queue")

        try:
            audio = self._audio()
        except Exception:
            audio = None

        if stype == "song":
            # Pause music so it can resume on dismiss; play the one-off sound.
            try:
                self._pre_wake_music = audio.state == "playing" if audio else False
                if audio:
                    audio.pause()
            except Exception as e:
                print(f"[Bridge] wake: pause music failed: {e}")
            self._stop_aux_audio()
            path = entry.get("source_data", "") or ""
            self._wake_service().play(path, volume, fade_ms, bool(entry.get("loop")))
        elif stype == "radio":
            # Start (or keep) the radio station.
            url = entry.get("source_data", "") or ""
            name = entry.get("source_label") or "Radio"
            try:
                radio = getattr(self, "_radio_svc", None)
                if radio is not None and radio.is_active and \
                        getattr(radio, "_station_url", None) == url:
                    # Same station already playing: just apply volume/fade.
                    self._fade_in_service(radio, volume, fade_ms / 1000.0)
                else:
                    self._stop_aux_audio()
                    svc = self._radio_service()
                    svc.play(url, name, 0.0 if fade_ms > 0 else volume)
                    if fade_ms > 0:
                        self._fade_in_service(svc, volume, fade_ms / 1000.0)
            except Exception as e:
                print(f"[Bridge] wake: radio failed: {e}")
        else:  # queue - resume the actual music player, fade in from 0
            self._stop_aux_audio()
            if audio:
                try:
                    st = audio.state
                    if st == "paused":
                        audio.play()
                    elif st in ("stopped", "ended"):
                        if getattr(audio, "_track_path", None):
                            audio.load_track(audio._track_path, auto_play=False)
                        audio.play()
                    # st == "playing": keep going - the fade-in provides the cue
                    audio.wake_fade_in(volume, fade_ms)
                except Exception as e:
                    print(f"[Bridge] wake: queue resume failed: {e}")
            # Nothing loaded to resume - fall back to a random library song so
            # the alarm still makes noise.
            if not audio or not getattr(audio, "_track_path", None):
                path = self._resolve_wake_source(entry)
                if path:
                    try:
                        audio.load_track(path, auto_play=True)
                        audio.wake_fade_in(volume, fade_ms)
                    except Exception as e:
                        print(f"[Bridge] wake: fallback play failed: {e}")

        # Show the popup (source-aware buttons in JS)
        self.player_event.emit("wake_fired", {"entry": entry_json})

    @pyqtSlot(str)
    def set_repeat_mode(self, mode_json: str):
        """Set repeat mode. mode_json: JSON string e.g. '{"mode":"line","target_id":3,"start_ms":1000,"end_ms":5000}'."""
        try:
            data = json.loads(mode_json) if mode_json else {}
            self._audio().set_repeat(
                data.get("mode", "off"),
                data.get("target_id"),
                data.get("start_ms"),
                data.get("end_ms"),
            )
        except Exception as e:
            print(f"[Bridge] set_repeat_mode failed: {e}")

    @pyqtSlot(result=str)
    def get_audiobook_root(self):
        try:
            return self._audio().get_audiobook_root()
        except Exception as e:
            print(f"[Bridge] get_audiobook_root failed: {e}")
            return ""

    @pyqtSlot(str)
    def set_audiobook_root(self, path):
        try:
            self._config_cache["audiobook_root"] = path
            if self._config_save_timer.isActive():
                self._config_save_timer.stop()
            self._config_save_timer.start()
            self._audio().set_audiobook_root(path)
        except Exception as e:
            print(f"[Bridge] set_audiobook_root failed: {e}")

    @pyqtSlot(str, result=str)
    def set_artist_data(self, json_args):
        """Save custom artist image or bio. json_args = {artist_name, image_url?, bio?}.
        Downloads image to covers/artists/ and updates the bio cache."""
        try:
            args = json.loads(json_args)
            artist_name = args.get("artist_name", "")
            image_url = args.get("image_url", "")
            bio = args.get("bio", "")
            from app.metadata import save_artist_data as _sad
            return _sad(artist_name, image_url, bio)
        except Exception as e:
            print(f"[Library] set_artist_data failed: {e}")
            return "{}"

    @staticmethod
    def _wiki_lang(lang):
        lang = (lang or "en").strip().lower()
        if not lang or len(lang) > 12 or any(c not in "abcdefghijklmnopqrstuvwxyz-" for c in lang):
            return "en"
        return lang

    @pyqtSlot(str, str, result=str)
    def wikipedia_search(self, query, lang="en"):
        """Search Wikipedia via the opensearch API. Returns JSON array."""
        try:
            import urllib.request
            lang = self._wiki_lang(lang)
            url = (
                f"https://{lang}.wikipedia.org/w/api.php"
                "?action=opensearch&search=" + urllib.parse.quote(query)
                + "&limit=5&format=json"
            )
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.read().decode("utf-8")
        except Exception as e:
            print(f"[Library] wikipedia_search failed: {e}")
            return "[]"

    @pyqtSlot(str, str, result=str)
    def wikipedia_extract(self, title, lang="en"):
        """Get the extract (first section) of a Wikipedia article. Returns JSON."""
        try:
            import urllib.request
            lang = self._wiki_lang(lang)
            url = (
                f"https://{lang}.wikipedia.org/w/api.php"
                "?action=query&titles=" + urllib.parse.quote(title)
                + "&prop=extracts&exintro=true&explaintext=true&format=json"
            )
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                pages = data.get("query", {}).get("pages", {})
                for page_id, page in pages.items():
                    if page_id != "-1" and "extract" in page:
                        page_title = page.get("title", title)
                        return json.dumps({
                            "title": page_title,
                            "extract": page["extract"],
                            "url": f"https://{lang}.wikipedia.org/wiki/{urllib.parse.quote(page_title)}"
                        })
                return json.dumps(None)
        except Exception as e:
            print(f"[Library] wikipedia_extract failed: {e}")
            return json.dumps(None)

    @pyqtSlot(int, str, str)
    def save_wiki_description(self, book_id, text, url):
        """Cache the Wikipedia description in the database."""
        try:
            from app.audiobook_scanner import save_wiki_description
            save_wiki_description(book_id, text, url)
        except Exception as e:
            print(f"[Bridge] save_wiki_description failed: {e}")

    @pyqtSlot(int, result=str)
    def fetch_audiobook_cover(self, book_id):
        """Search online for audiobook cover art. Returns the saved path."""
        try:
            from app.audiobook_scanner import fetch_cover_art_online
            return fetch_cover_art_online(book_id) or ""
        except Exception as e:
            print(f"[Bridge] fetch_audiobook_cover failed: {e}")
            return ""

    @pyqtSlot(int, str, result=str)
    def download_audiobook_cover_from_url(self, book_id, url):
        """Download a cover image from a URL and save to the audiobook's folder. Returns local path."""
        try:
            from app.audiobook_scanner import download_cover_from_url
            return download_cover_from_url(book_id, url) or ""
        except Exception as e:
            print(f"[Bridge] download_audiobook_cover_from_url failed: {e}")
            return ""

    @pyqtSlot(int, result=str)
    def write_audiobook_metadata(self, book_id):
        """Write audiobook metadata into each chapter audio file. Returns JSON summary."""
        try:
            from app.audiobook_scanner import write_audiobook_metadata as _wam
            return json.dumps(_wam(book_id))
        except Exception as e:
            print(f"[Bridge] write_audiobook_metadata failed: {e}")
            return json.dumps({"written": 0, "skipped": 0, "errors": [str(e)]})

    @pyqtSlot(result=str)
    def pick_artist_image(self):
        """Open a file picker for selecting an artist image. Returns file path."""
        try:
            from PyQt6.QtWidgets import QFileDialog
            path, _ = QFileDialog.getOpenFileName(
                None, "Select Artist Image", "",
                "Images (*.jpg *.jpeg *.png *.webp)"
            )
            return path or ""
        except Exception as e:
            print(f"[Library] pick_artist_image failed: {e}")
            return ""

    @pyqtSlot(result=str)
    def pick_wake_sound(self):
        """Open a file picker for a wake alarm sound outside the library."""
        try:
            from PyQt6.QtWidgets import QFileDialog
            path, _ = QFileDialog.getOpenFileName(
                None, "Select Alarm Sound", "",
                "Audio (*.mp3 *.flac *.wav *.ogg *.m4a *.aac *.opus *.wma *.aiff);;All Files (*)"
            )
            return path or ""
        except Exception as e:
            print(f"[Bridge] pick_wake_sound failed: {e}")
            return ""

    @pyqtSlot(result=str)
    def pick_book_file(self):
        """Open a file picker for selecting a book file (PDF, EPUB, etc.)."""
        try:
            from PyQt6.QtWidgets import QFileDialog
            path, _ = QFileDialog.getOpenFileName(
                None, "Select Book File", "",
                "Books (*.pdf *.epub *.txt *.fb2 *.mobi);;All Files (*)"
            )
            return path or ""
        except Exception as e:
            print(f"[Bridge] pick_book_file failed: {e}")
            return ""

    # ── Book page cache (gzip-compressed JSON) ──────────────────────────

    @pyqtSlot(int, int, result=str)
    def get_book_page_cache(self, book_id, file_index=0):
        """Load cached paginated pages for a book. Returns JSON string or empty."""
        try:
            import gzip, json
            from app.book_converter import get_html_path
            cache_dir = get_html_path(book_id, file_index).parent
            cache_file = cache_dir / "pages.json.gz"
            if not cache_file.exists():
                return ""
            with gzip.open(cache_file, 'rt', encoding='utf-8') as f:
                return f.read()
        except Exception as e:
            print(f"[Bridge] get_book_page_cache failed: {e}")
            return ""

    @pyqtSlot(int, str, int)
    def save_book_page_cache(self, book_id, data_json, file_index=0):
        """Save paginated pages cache for a book (gzip-compressed JSON)."""
        try:
            import gzip, json
            from app.book_converter import get_html_path
            cache_dir = get_html_path(book_id, file_index).parent
            cache_dir.mkdir(parents=True, exist_ok=True)
            cache_file = cache_dir / "pages.json.gz"
            with gzip.open(cache_file, 'wt', encoding='utf-8') as f:
                f.write(data_json)
        except Exception as e:
            print(f"[Bridge] save_book_page_cache failed: {e}")

    @pyqtSlot(str, int)
    def invalidate_book_page_cache(self, book_id, file_index=0):
        """Delete cached paginated pages for a book (font change forces re-pagination).
        Does NOT delete book.html — the converted HTML content is unaffected by font changes."""
        try:
            from app.book_converter import get_html_path
            cache_dir = get_html_path(book_id, file_index).parent
            cache_file = cache_dir / "pages.json.gz"
            if cache_file.exists():
                cache_file.unlink()
        except Exception as e:
            print(f"[Bridge] invalidate_book_page_cache failed: {e}")

    @pyqtSlot(str, result=str)
    def find_lyrics_for_audio(self, audio_path):
        """Check the same directory as the audio file for a matching lyrics file."""
        try:
            p = Path(audio_path)
            if not p.is_file():
                return ""
            base = p.stem
            exts = ['.ttml', '.lrc', '.srt', '.vtt', '.txt', '.lyricsfile', '.srv1', '.srv2', '.srv3', '.audacity', '.json']
            # Prefer richer formats first, then LRC, then others
            for ext in exts:
                candidate = p.parent / (base + ext)
                if candidate.is_file():
                    return str(candidate)
            return ""
        except Exception as e:
            print(f"[Auto-detect] failed: {e}")
            return ""

    @pyqtSlot(str, result=str)
    def list_lyrics_files(self, audio_path):
        """Return a JSON array of ALL sidecar lyrics file paths for an audio
        file (exact-stem match, all known lyric extensions). The overlay uses
        this to offer every source instead of only the first."""
        try:
            p = Path(audio_path)
            if not p.is_file():
                return "[]"
            base = p.stem
            exts = ['.ttml', '.lrc', '.srt', '.vtt', '.txt', '.lyricsfile', '.srv1', '.srv2', '.srv3', '.audacity', '.json']
            out = [str(p.parent / (base + ext)) for ext in exts if (p.parent / (base + ext)).is_file()]
            return json.dumps(out)
        except Exception as e:
            print(f"[Lyrics] list_lyrics_files failed: {e}")
            return "[]"

    @pyqtSlot(str, result=str)
    def search_lrclib(self, query: str):
        """Proxy an LRCLIB search through the Python backend to avoid
        CORS restrictions in Qt WebEngine. Uses the v2 beta summary search;
        falls back to v1 while v2 is being stabilized. Returns empty string
        immediately; results are emitted via lrclib_result."""
        import urllib.request
        import urllib.parse
        import threading

        def _fetch():
            params = urllib.parse.urlencode({"q": query})
            headers = {"User-Agent": USER_AGENT}

            def _get(u):
                req = urllib.request.Request(u, headers=headers)
                with urllib.request.urlopen(req, timeout=10) as resp:
                    return resp.read().decode("utf-8")

            try:
                result = _get(f"https://lrclib.net/api/v2/search?{params}")
                # v2 returns a JSON array of summaries; make sure it is valid.
                if not isinstance(__import__("json").loads(result), list):
                    raise ValueError("unexpected v2 response")
            except Exception as e:
                print(f"[LRCLIB] v2 search failed ({e}); falling back to v1", flush=True)
                try:
                    result = _get(f"https://lrclib.net/api/search?{params}")
                except Exception as e2:
                    print(f"[LRCLIB] search_lrclib failed: {e2}", flush=True)
                    result = "[]"
            self.lrclib_result.emit(query, result)

        threading.Thread(target=_fetch, daemon=True).start()
        return ""

    @pyqtSlot(int)
    def fetch_lrclib(self, record_id: int):
        """Fetch the full lyrics record for a v2 search result. Emits
        lrclib_record_result(id, json)."""
        import urllib.request
        import threading

        rid = int(record_id)

        def _fetch():
            try:
                url = f"https://lrclib.net/api/get/{rid}"
                req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
                with urllib.request.urlopen(req, timeout=10) as resp:
                    result = resp.read().decode("utf-8")
            except Exception as e:
                print(f"[LRCLIB] fetch_lrclib({rid}) failed: {e}", flush=True)
                result = "{}"
            self.lrclib_record_result.emit(str(rid), result)

        threading.Thread(target=_fetch, daemon=True).start()

    @pyqtSlot(str)
    def publish_lrclib(self, json_args):
        import hashlib
        import threading
        import urllib.error
        import urllib.request

        try:
            args = json.loads(json_args or "{}")
        except Exception as e:
            print(f"[LRCLIB] invalid publish payload: {e}", flush=True)
            return

        job_id = str(args.get("job_id") or "")

        def _publish():
            try:
                challenge_req = urllib.request.Request(
                    "https://lrclib.net/api/request-challenge",
                    data=b"",
                    headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(challenge_req, timeout=20) as resp:
                    challenge = json.loads(resp.read().decode("utf-8"))
                prefix = str(challenge.get("prefix") or "")
                target = bytes.fromhex(str(challenge.get("target") or ""))
                if not prefix or not target:
                    raise ValueError("Invalid challenge response")
                nonce = 0
                while True:
                    digest = hashlib.sha256((prefix + str(nonce)).encode("utf-8")).digest()
                    if digest <= target:
                        break
                    nonce += 1
                payload = {
                    "trackName": str(args.get("trackName") or ""),
                    "artistName": str(args.get("artistName") or ""),
                    "albumName": str(args.get("albumName") or ""),
                    "duration": int(args.get("duration") or 0),
                }
                for key in ("plainLyrics", "syncedLyrics", "lyricsfile"):
                    value = args.get(key)
                    if value:
                        payload[key] = str(value)
                publish_req = urllib.request.Request(
                    "https://lrclib.net/api/publish",
                    data=json.dumps(payload).encode("utf-8"),
                    headers={
                        "User-Agent": USER_AGENT,
                        "Content-Type": "application/json",
                        "Accept": "application/json",
                        "X-Publish-Token": f"{prefix}:{nonce}",
                    },
                    method="POST",
                )
                with urllib.request.urlopen(publish_req, timeout=30) as resp:
                    status = resp.status
                    body = resp.read().decode("utf-8")
                result = {"ok": 200 <= status < 300, "status": status, "body": body}
            except urllib.error.HTTPError as e:
                try:
                    body = e.read().decode("utf-8")
                except Exception:
                    body = ""
                result = {"ok": False, "status": e.code, "body": body}
            except Exception as e:
                result = {"ok": False, "status": 0, "body": str(e)}
            print(f"[LRCLIB] publish {job_id}: status={result.get('status')}", flush=True)
            self.lrclib_publish_result.emit(job_id, json.dumps(result))

        threading.Thread(target=_publish, daemon=True).start()

    @pyqtSlot()
    def check_for_updates(self):
        from app import updater

        def _check():
            try:
                result = updater.check_for_update()
            except Exception as e:
                print(f"[Updater] check failed: {e}", flush=True)
                result = {"ok": False, "error": str(e)}
            self.update_check_result.emit(json.dumps(result))

        threading.Thread(target=_check, daemon=True, name="update-check").start()

    @pyqtSlot(str)
    def get_update_notes(self, version):
        from app import updater

        key = str(version or "")

        def _notes():
            try:
                result = updater.fetch_release_notes(key)
            except Exception as e:
                print(f"[Updater] notes failed: {e}", flush=True)
                result = {"ok": False, "error": str(e)}
            self.update_notes_result.emit(key, json.dumps(result))

        threading.Thread(target=_notes, daemon=True, name="update-notes").start()

    @pyqtSlot(str)
    def install_update(self, json_args):
        from app import updater

        try:
            args = json.loads(json_args or "{}")
        except Exception as e:
            print(f"[Updater] invalid install payload: {e}", flush=True)
            return
        job_id = str(args.get("job_id") or "")
        cancel_event = threading.Event()
        with self._update_cancel_lock:
            self._update_cancels[job_id] = cancel_event

        def _progress(downloaded, total):
            self.update_progress.emit(job_id, int(downloaded or 0), int(total or 0))

        def _install():
            result = {"ok": False, "error": "Update failed."}
            try:
                result = updater.install_update(cancel_event=cancel_event, progress=_progress)
                result["ok"] = True
            except updater.UpdateCancelled:
                result = {"ok": False, "cancelled": True, "error": "Update cancelled."}
            except Exception as e:
                print(f"[Updater] install failed: {e}", flush=True)
                result = {"ok": False, "error": str(e)}
            finally:
                with self._update_cancel_lock:
                    self._update_cancels.pop(job_id, None)
            self.update_result.emit(job_id, json.dumps(result))

        threading.Thread(target=_install, daemon=True, name="update-install").start()

    @pyqtSlot(str)
    def cancel_update(self, job_id):
        with self._update_cancel_lock:
            event = self._update_cancels.get(str(job_id or ""))
        if event is not None:
            event.set()

    @pyqtSlot(result=str)
    def restart_for_update(self):
        try:
            if self.editor_has_unsaved_work():
                return json.dumps({"ok": False, "error": "Save or export your lyrics edits before restarting."})
            if self.has_active_alarms():
                return json.dumps({"ok": False, "error": "Disarm active alarms before restarting."})
            from app import updater
            updater.launch_after_exit()
            from PyQt6.QtWidgets import QApplication
            app = QApplication.instance()
            if app is not None:
                QTimer.singleShot(250, app.quit)
            return json.dumps({"ok": True})
        except Exception as e:
            print(f"[Updater] restart failed: {e}", flush=True)
            return json.dumps({"ok": False, "error": str(e)})

    # ── Status ──

    @pyqtSlot(bool)
    def set_close_to_tray(self, enabled):
        """Persist the close-to-tray preference and apply it live."""
        enabled = bool(enabled)
        self._config_cache["close_to_tray"] = enabled
        if self._config_save_timer.isActive():
            self._config_save_timer.stop()
        self._config_save_timer.start()
        try:
            from app.main import _app_window
            if _app_window is not None:
                _app_window.set_close_to_tray(enabled)
        except Exception as e:
            print(f"[Tray] apply failed: {e}")

    @pyqtSlot(bool, result=str)
    def set_start_on_login(self, enabled):
        """Write or remove the XDG autostart entry."""
        enabled = bool(enabled)
        try:
            from app.autostart import set_enabled
            ok, error = set_enabled(enabled)
        except Exception as e:
            ok, error = False, str(e)
        if not ok:
            enabled = False
            print(f"[Autostart] {error}")
        self._config_cache["start_on_login"] = enabled
        if self._config_save_timer.isActive():
            self._config_save_timer.stop()
        self._config_save_timer.start()
        return json.dumps({"ok": ok, "enabled": enabled, "error": error})

    @pyqtSlot(result=str)
    def get_status(self):
        """Return JSON with current state (loaded models, device, etc.)."""
        return json.dumps({
            "device": self._backend.device,
            "demucs_loaded": self._backend._separator is not None,
            "roformer_loaded": self._backend._roformer_separator is not None,
            "loaded_models": self._backend._loaded_model_keys,
            "auto_time_backends": self._backend.backends,
            "asr_models": ASR_MODELS,
            "demucs_models": DEMUCS_MODELS,
            "roformer_models": ROFORMER_MODELS,
        })

    @pyqtSlot(str, result=str)
    def check_model_cache(self, model_key):
        """Check if a model is already cached locally."""
        return json.dumps({"cached": is_model_cached(model_key)})

    @pyqtSlot(result=str)
    def get_models_status(self):
        """Return status of all models for the Manage Models UI."""
        return json.dumps(get_all_models_status())

    @pyqtSlot(str)
    def download_model(self, model_key):
        """Download an ASR/Demucs/RoFormer model in the background.
        Result is emitted via model_download_done(model_key, json) so the
        UI thread is never blocked by a large download."""
        if not hasattr(self, "_model_download_workers"):
            self._model_download_workers = []
        if not hasattr(self, "_model_download_keys"):
            self._model_download_keys = set()
        if model_key in self._model_download_keys:
            print(f"[ModelDownload] {model_key} already in progress; ignoring duplicate",
                  flush=True)
            return
        self._model_download_keys.add(model_key)

        def _progress(done, total):
            try:
                self.model_download_progress.emit(json.dumps({
                    "key": model_key,
                    "done": int(done),
                    "total": int(total),
                }))
            except Exception:
                pass

        w = _Worker(download_model, "Model Download", model_key,
                    progress_cb=_progress)
        self._model_download_workers.append(w)
        w.result_ready.connect(
            lambda res: self.model_download_done.emit(model_key, res)
        )
        w.error.connect(
            lambda err: self.model_download_done.emit(
                model_key, json.dumps({"status": "error", "message": str(err)})
            )
        )
        w.finished.connect(lambda: self._model_download_keys.discard(model_key))
        w.finished.connect(lambda: self._prune_model_download_workers(w))
        w.finished.connect(w.deleteLater)
        w.start()

    def _prune_model_download_workers(self, w):
        try:
            self._model_download_workers = [
                x for x in self._model_download_workers if x is not w
            ]
        except Exception:
            pass

    @pyqtSlot(str, result=str)
    def delete_model(self, model_key):
        """Delete a cached model from disk. Returns status JSON."""
        result = delete_model(model_key)
        return json.dumps(result)

    # ── Auto-Time (full pipeline) ──

    @pyqtSlot(str, str, bool, str, str, str)
    def run_auto_time(self, audio_path, language, use_demucs, model_key, demucs_model, separator_type="demucs"):
        """
        Run the full auto-time pipeline in a background thread.

        Args:
            audio_path: Path to the audio file on disk.
            language: ISO 639-1 code or empty string for auto-detect.
            use_demucs: Whether to run vocal separation first.
            model_key: ASR model key (e.g. "qwen3_1.7B", "parakeet_0.6B").
            demucs_model: Demucs model name (e.g. "htdemucs_ft").
            separator_type: "demucs" (fast) or "roformer" (best quality).
        """
        _vram_msg = _vram_guard_message(self._backend, model_key)
        if _vram_msg:
            print(f"[DBG RunAT] VRAM pre-flight blocked {model_key}", flush=True)
            self.error.emit(_vram_msg)
            return
        _tid = threading.current_thread().name
        _old_alive = self._worker is not None and self._worker.isRunning()
        print(f"[DBG RunAT] {_tid} entry  old_worker_alive={_old_alive}  old_worker_id={id(self._worker) if self._worker else None}", flush=True)
        if self._worker and self._worker.isRunning():
            # Force-stop any stuck old worker before starting a new one
            print(f"[DBG RunAT] {_tid} force-stopping old worker...", flush=True)
            self._worker.cancel_event.set()
            self._backend._kill_all_subprocesses()
            # Don't block — just terminate and let it die in the background
            self._worker.terminate()
            print(f"[DBG RunAT] {_tid} old worker terminate() called (non-blocking)", flush=True)
            # Auto-Time work runs in separate worker processes (torch never loads
            # here), so there is no CUDA cache to empty in this process.
            import gc; gc.collect()
            # Clean up backend model references
            self._backend._separator = None
            self._backend._separator_model_name = None
            self._backend._roformer_separator = None

        # Clear recently_cancelled — fresh run starting
        self._recently_cancelled = False

        lang = language if language else None
        self._worker = _Worker(
            self._backend.auto_time,
            "Auto-Time",  # label for heartbeat
            audio_path,
            lang,
            model_key,
            use_demucs,
            demucs_model,
            separator_type,
        )
        # Give the backend access to the cancel event
        self._backend._cancel_event = self._worker.cancel_event
        self._worker.progress.connect(self.progress.emit)
        self._worker.error.connect(self._on_worker_error)
        self._worker.result_ready.connect(self._on_worker_finished)
        self._worker.heartbeat.connect(self.progress.emit)
        self._heartbeat_timer = QTimer()
        self._heartbeat_timer.timeout.connect(self._pulse_heartbeat)
        self._heartbeat_timer.start(30000)  # every 30s
        self._worker_start_time = time.time()
        self._worker.finished.connect(self._stop_heartbeat)
        print(f"[DBG RunAT] {_tid} starting new worker id={id(self._worker)}", flush=True)
        self._worker.start()

    def _stop_heartbeat(self):
        if self._heartbeat_timer and self._heartbeat_timer.isActive():
            self._heartbeat_timer.stop()

    def _on_worker_error(self, message):
        _tid = threading.current_thread().name
        print(f"[DBG Worker] {_tid} _on_worker_error: {message[:200]}", flush=True)
        self._stop_heartbeat()
        self.error.emit(message)

    def _pulse_heartbeat(self):
        if self._worker and self._worker.isRunning():
            elapsed = int(time.time() - self._worker_start_time)
            self._worker.maybe_heartbeat()
            self.progress.emit(f"Still working... ({elapsed}s elapsed)")

    def _on_worker_finished(self, result):
        _tid = threading.current_thread().name
        print(f"[DBG Worker] {_tid} _on_worker_finished: {result[:200] if result else '(empty)'}", flush=True)
        self._stop_heartbeat()
        self.result_ready.emit(result)

    # ── Demucs only ──

    @pyqtSlot(str, str)
    def run_demucs_only(self, audio_path, output_path):
        """Run vocal separation only. Returns path to vocals WAV."""
        if self._worker and self._worker.isRunning():
            self.error.emit("Auto-Time is already running")
            return

        def _do():
            vocals_path = self._backend._run_separation_subprocess(
                audio_path, "demucs", DEFAULT_DEMUCS_MODEL,
            )
            if output_path and vocals_path != output_path:
                shutil.copy2(vocals_path, output_path)
                return {"vocals_path": output_path}
            return {"vocals_path": vocals_path}

        self._worker = _Worker(_do)
        self._worker.progress.connect(self.progress.emit)
        self._worker.error.connect(self.error.emit)
        self._worker.result_ready.connect(self.result_ready.emit)
        self._worker.start()

    # ── Transcribe only ──

    @pyqtSlot(str, str, str)
    def run_transcribe_only(self, audio_path, language, model_key):
        """Run transcription only. Returns word list as JSON."""
        if self._worker and self._worker.isRunning():
            self.error.emit("Auto-Time is already running")
            return

        _vram_msg = _vram_guard_message(self._backend, model_key)
        if _vram_msg:
            print(f"[DBG TranscribeOnly] VRAM pre-flight blocked {model_key}", flush=True)
            self.error.emit(_vram_msg)
            return

        lang = language if language else None
        self._worker = _Worker(
            self._backend.transcribe,
            "Transcribing",
            audio_path,
            lang,
            model_key,
        )
        self._worker.progress.connect(self.progress.emit)
        self._worker.error.connect(self.error.emit)
        self._worker.result_ready.connect(self.result_ready.emit)
        self._worker.start()

    # ── Pre-load models ──

    @pyqtSlot(str)
    def load_auto_time_model(self, model_key):
        """Pre-load an ASR model in the background."""
        if self._worker and self._worker.isRunning():
            self.error.emit("A model is already loading")
            return

        self._worker = _Worker(self._backend.load_model, model_key)
        self._worker.progress.connect(self.progress.emit)
        self._worker.error.connect(self.error.emit)
        self._worker.start()

    @pyqtSlot()
    @pyqtSlot(str, str)
    def run_roformer_only(self, audio_path, output_path):
        """Run vocal separation with BS-RoFormer only. Returns path to vocals WAV."""
        if self._worker and self._worker.isRunning():
            self.error.emit("Auto-Time is already running")
            return

        def _do():
            vocals_path = self._backend._run_separation_subprocess(
                audio_path, "roformer", DEFAULT_DEMUCS_MODEL,
            )
            if output_path and vocals_path != output_path:
                shutil.copy2(vocals_path, output_path)
                return {"vocals_path": output_path}
            return {"vocals_path": vocals_path}

        self._worker = _Worker(_do)
        self._worker.progress.connect(self.progress.emit)
        self._worker.error.connect(self.error.emit)
        self._worker.result_ready.connect(self.result_ready.emit)
        self._worker.start()

    # ── Cancel ──

    @pyqtSlot()
    def cancel(self):
        """Cancel the current Auto-Time operation (non-blocking)."""
        _t0 = time.time()
        _tid = threading.current_thread().name
        worker_alive = self._worker is not None and self._worker.isRunning()
        print(f"[DBG Cancel] {_tid} entry  t={_t0:.3f}  worker_alive={worker_alive}  worker_id={id(self._worker) if self._worker else None}", flush=True)
        if worker_alive:
            # Signal cooperative cancellation
            self._worker.cancel_event.set()
            # Kill any subprocess the backend spawned (separation + ASR)
            self._backend._kill_all_subprocesses()
            # Mark as recently cancelled — guards check_setup() from touching torch
            self._recently_cancelled = True
            QTimer.singleShot(10000, self._clear_recently_cancelled)
            # Clean up backend model references
            self._backend._separator = None
            self._backend._separator_model_name = None
            self._backend._roformer_separator = None
            self._backend._asr_proc = None
            self._backend._sep_proc = None
            # Auto-Time work runs in separate worker processes (torch never loads
            # here), so there is no CUDA cache to empty in this process.
            import gc; gc.collect()
            # Kill orphaned child processes immediately (loky/joblib workers from audio_separator)
            self._kill_orphaned_children()
            # Force-kill the thread after a short grace period (non-blocking)
            _old_worker_ref = self._worker
            QTimer.singleShot(2000, lambda: self._force_stop_worker_ref(_old_worker_ref))
            self._stop_heartbeat()
            self.progress.emit("Cancelled")
        else:
            print(f"[DBG Cancel] {_tid} no running worker — nothing to cancel", flush=True)
        _t_end = time.time()
        print(f"[DBG Cancel] {_tid} EXIT  total_elapsed={_t_end-_t0:.3f}s", flush=True)

    def _force_stop_worker_ref(self, worker_ref):
        """Force-terminate a stuck worker thread and its orphaned child processes (non-blocking)."""
        if worker_ref and worker_ref.isRunning():
            _tid = threading.current_thread().name
            print(f"[DBG Cancel] {_tid} _force_stop_worker: terminate() after grace period  worker_id={id(worker_ref)}", flush=True)
            worker_ref.terminate()
            # Kill orphaned child processes (loky/joblib workers from audio_separator)
            self._kill_orphaned_children()
            # Check after a short delay
            QTimer.singleShot(2000, lambda: self._verify_worker_stopped_ref(worker_ref))

    def _kill_orphaned_children(self):
        """Kill orphaned child processes (e.g. loky workers from audio_separator)."""
        import os, signal
        my_pid = os.getpid()
        killed = []
        # Don't kill QWebEngine/chromium processes
        _SKIP_KEYWORDS = ['chrome', 'chromium', 'webengine', 'zygote', 'gpu-process', 'renderer']
        try:
            for entry in os.listdir('/proc'):
                if not entry.isdigit():
                    continue
                pid = int(entry)
                if pid == my_pid:
                    continue
                try:
                    with open(f'/proc/{pid}/stat', 'r') as f:
                        stat_line = f.read()
                    # Format: pid (comm) state ppid ...
                    # comm can contain spaces and parens — find the last ')'
                    close_paren = stat_line.rfind(')')
                    if close_paren == -1:
                        continue
                    after_comm = stat_line[close_paren+2:].split()
                    ppid = int(after_comm[3])
                    if ppid == my_pid:
                        cmdline_path = f'/proc/{pid}/cmdline'
                        with open(cmdline_path, 'r') as cf:
                            cmdline = cf.read().replace('\x00', ' ').strip()
                        cmd_lower = cmdline.lower()
                        # Skip browser processes
                        if any(kw in cmd_lower for kw in _SKIP_KEYWORDS):
                            continue
                        # Kill loky/joblib/onnx workers, or any unknown Python child
                        if any(kw in cmd_lower for kw in ['loky', 'joblib', 'onnx', 'audio.separator', 'multiprocessing']) \
                           or ('python' in cmd_lower and 'main.py' not in cmd_lower):
                            print(f"[DBG Cancel] killing orphaned child {pid}: {cmdline[:120]}", flush=True)
                            os.kill(pid, signal.SIGTERM)
                            killed.append(pid)
                except (FileNotFoundError, PermissionError, ProcessLookupError, ValueError):
                    pass
        except Exception as e:
            print(f"[DBG Cancel] _kill_orphaned_children error: {e}", flush=True)
        if killed:
            print(f"[DBG Cancel] killed {len(killed)} orphaned children: {killed}", flush=True)
        else:
            print(f"[DBG Cancel] no orphaned children found", flush=True)

    def _verify_worker_stopped_ref(self, worker_ref):
        """Verify worker stopped after force-terminate."""
        if worker_ref and worker_ref.isRunning():
            print(f"[DBG Cancel] WARNING: worker {id(worker_ref)} still alive after terminate!", flush=True)
        else:
            print(f"[DBG Cancel] worker {id(worker_ref)} confirmed stopped", flush=True)

    def _clear_recently_cancelled(self):
        """Clear the recently_cancelled flag after cooldown."""
        self._recently_cancelled = False
        print(f"[DBG Cancel] _recently_cancelled cleared", flush=True)

    # ── Debug / Visibility ──

    @pyqtSlot(result=bool)
    def is_processing(self):
        """Check if an Auto-Time operation is currently running."""
        _worker_alive = self._worker is not None and self._worker.isRunning()
        _install_alive = self._install_worker is not None and self._install_worker.isRunning()
        result = _worker_alive or _install_alive
        print(f"[DBG IsProc] is_processing={result}  worker_alive={_worker_alive}  install_alive={_install_alive}", flush=True)
        return result

    @pyqtSlot(result=str)
    def get_audio_path(self):
        """Return the current audio file path from the main window."""
        try:
            from app.main import _app_window
            return _app_window.get_audio_path() if _app_window else ""
        except Exception:
            return ""

    @pyqtSlot(result=str)
    def debug_gpu(self):
        """Return current GPU debug info as JSON.

        Torch never loads in this process (Auto-Time runs in worker subprocesses), so
        torch fields are reported via the Auto-Time environment when available."""
        info = {
            "torch_version": "N/A",
            "cuda_available": False,
            "cudnn_benchmark": "N/A",
            "device_count": 0,
            "current_device": None,
            "device_name": "N/A",
            "hip_version": None,
            "demucs_device": self._backend.device,
            "auto_time_backends": self._backend.backends,
        }
        try:
            import json as _json
            import subprocess as _sp
            probe = (
                "import json,torch;"
                "c=torch.cuda.is_available();"
                "print(json.dumps({"
                "'v':torch.__version__,'cuda':c,"
                "'hip':getattr(torch.version,'hip',None),"
                "'count':torch.cuda.device_count() if c else 0,"
                "'name':torch.cuda.get_device_name(0) if c else 'N/A',"
                "'bench':str(torch.backends.cudnn.benchmark) if hasattr(torch.backends,'cudnn') else 'N/A'"
                "}))"
            )
            out = _sp.run([resolve_auto_time_python(), "-s", "-c", probe],
                          capture_output=True, text=True, timeout=10, env=auto_time_env())
            line = ""
            for l in reversed((out.stdout or "").splitlines()):
                if l.strip().startswith("{"):
                    line = l.strip()
                    break
            if line:
                t = _json.loads(line)
                info["torch_version"] = t.get("v", "N/A")
                info["cuda_available"] = t.get("cuda", False)
                info["hip_version"] = t.get("hip")
                info["device_count"] = t.get("count", 0)
                info["device_name"] = t.get("name", "N/A")
                info["cudnn_benchmark"] = t.get("bench", "N/A")
        except Exception:
            info["torch_version"] = "not available in this process"
        return json.dumps(info, indent=2)

    def _start_app_backup_job(self, job, action):
        with self._app_backup_state_lock:
            if self._app_backup_active:
                return json.dumps({
                    "success": False,
                    "error": "Another app-data operation is already running.",
                })
            self._app_backup_active = True

        def _run():
            result = {"success": False}
            try:
                result = action() or {"success": False}
                if job == "restore" and result.get("success"):
                    try:
                        if _CONFIG_FILE.exists():
                            restored = json.loads(_CONFIG_FILE.read_text(encoding="utf-8"))
                            if isinstance(restored, dict):
                                self._config_cache = restored
                    except Exception as e:
                        logger.warning("[Backup] config reload after restore failed: %s", e)
            except Exception as e:
                logger.error("[Backup] %s failed: %s", job, e)
                result = {"success": False, "error": str(e)}
            finally:
                with self._app_backup_state_lock:
                    self._app_backup_active = False
            try:
                self.app_backup_done.emit(job, json.dumps(result))
            except Exception as e:
                logger.warning("[Backup] could not emit completion: %s", e)

        threading.Thread(
            target=_run, daemon=True, name=f"app-backup-{job}",
        ).start()
        return json.dumps({"success": True, "started": True})

    @pyqtSlot(result=str)
    def get_backup_info(self):
        """Return backup status as JSON."""
        from app.app_backup import get_backup_info
        return json.dumps(get_backup_info())

    @pyqtSlot(result=str)
    def get_backup_details(self):
        """Return detailed app-data backup info as JSON."""
        from app.app_backup import get_backup_details
        return json.dumps(get_backup_details())

    @pyqtSlot(str, result=str)
    def restore_backup(self, slot):
        """Restore full app data from the latest or known-good zip."""
        from app.app_backup import restore_from_slot
        slot = str(slot or "latest")
        return self._start_app_backup_job(
            "restore", lambda: {"success": restore_from_slot(slot)},
        )

    @pyqtSlot(result=str)
    def create_backup_now(self):
        """Start an immediate full app-data backup."""
        from app.app_backup import create_backup
        return self._start_app_backup_job(
            "backup", lambda: {"success": create_backup()},
        )

    @pyqtSlot(result=str)
    def save_known_good(self):
        """Start saving current app data as a known-good zip."""
        from app.app_backup import save_known_good
        return self._start_app_backup_job(
            "known_good", lambda: {"success": save_known_good()},
        )

    # ── Equalizer ──

    @pyqtSlot(str, result=str)
    def set_eq(self, gains_json):
        """Apply EQ gains. gains_json is a JSON array of 10 float values (dB)."""
        import json as _json
        try:
            gains = _json.loads(gains_json)
            if not isinstance(gains, list) or len(gains) != 10:
                return json.dumps({"success": False})
            # Store gains. Do NOT flip eq_enabled: changing gains (or the panel
            # loading them) must not turn the EQ on.
            self._config_cache["eq_gains"] = gains
            self._config_save_timer.start()
            # Apply to audio service
            if self._audio_service:
                self._audio_service.set_eq_gains(gains)
            if getattr(self, "_cd_svc", None):
                self._cd_svc.set_eq_gains(gains)
            return json.dumps({"success": True})
        except Exception as e:
            logger.error("[Bridge] set_eq failed: %s", e)
            return json.dumps({"success": False})

    @pyqtSlot(bool, result=str)
    def set_eq_enabled(self, enabled):
        """Enable or disable EQ."""
        try:
            self._config_cache["eq_enabled"] = enabled
            self._config_save_timer.start()
            if self._audio_service:
                self._audio_service.set_eq_enabled(enabled)
            if getattr(self, "_cd_svc", None):
                self._cd_svc.set_eq_enabled(enabled)
            return json.dumps({"success": True})
        except Exception as e:
            logger.error("[Bridge] set_eq_enabled failed: %s", e)
            return json.dumps({"success": False})

    @pyqtSlot(result=str)
    def get_eq_enabled(self):
        """Return whether EQ is enabled."""
        try:
            enabled = self._config_cache.get("eq_enabled", False)
            return json.dumps(enabled)
        except Exception:
            return json.dumps(False)

    @pyqtSlot(result=str)
    def clear_eq(self):
        """Clear all EQ bands and disable."""
        try:
            self._config_cache["eq_gains"] = [0.0] * 10
            self._config_cache["eq_enabled"] = False
            self._config_save_timer.start()
            if self._audio_service:
                self._audio_service.clear_eq()
            if getattr(self, "_cd_svc", None):
                self._cd_svc.set_eq_gains([0.0] * 10)
                self._cd_svc.set_eq_enabled(False)
            return json.dumps({"success": True})
        except Exception as e:
            logger.error("[Bridge] clear_eq failed: %s", e)
            return json.dumps({"success": False})

    @pyqtSlot(result=str)
    def get_eq_gains(self):
        """Return current EQ gains from config."""
        try:
            gains = self._config_cache.get("eq_gains", [0.0] * 10)
            return json.dumps(gains)
        except Exception:
            return json.dumps([0.0] * 10)

    @pyqtSlot(result=str)
    def get_custom_eq_presets(self):
        """Return custom EQ presets from config."""
        try:
            presets = self._config_cache.get("eq_custom_presets", {})
            return json.dumps(presets)
        except Exception:
            return json.dumps({})

    @pyqtSlot(str, result=str)
    def save_custom_eq_presets(self, presets_json):
        """Save custom EQ presets to config."""
        try:
            import json as _json
            presets = _json.loads(presets_json or '{}')
            self._config_cache["eq_custom_presets"] = presets
            self._config_save_timer.start()
            return json.dumps({"success": True})
        except Exception as e:
            logger.error("[Bridge] save_custom_eq_presets failed: %s", e)
            return json.dumps({"success": False})

    @pyqtSlot(result=int)
    def get_http_port(self):
        """Get the local HTTP server port (used by visualizer for audio streaming)."""
        return self._http_port

    @pyqtSlot(result=str)
    def get_cd_burn_dirs(self):
        """Return default staging/export directories for Music Backup."""
        try:
            from app.cd.burn import STAGING_DIR
            return json.dumps({
                "staging": str(STAGING_DIR),
                "export": str(Path.home() / "Aria Backups"),
            })
        except Exception as e:
            print(f"[Bridge] get_cd_burn_dirs failed: {e}")
            return json.dumps({"staging": "", "export": ""})

    @pyqtSlot(result=int)
    def get_cpu_count(self):
        """Return the number of CPU cores available to this process."""
        try:
            return max(1, len(os.sched_getaffinity(0)))
        except Exception:
            return max(1, os.cpu_count() or 1)

    def set_http_port(self, port: int) -> None:
        """Set the HTTP server port (called by main.py after server starts)."""
        self._http_port = port
        if getattr(self, "_cd_svc", None):
            try:
                self._cd_svc.set_http_port(port)
            except Exception:
                pass

    # ── Audiobook Methods ───────────────────────────────────────────

    @pyqtSlot(result=str)
    def get_audiobooks(self):
        """Return all audiobooks as JSON."""
        try:
            from app.audiobook_scanner import get_all_audiobooks
            books = get_all_audiobooks()
            return json.dumps(books)
        except Exception as e:
            print(f"[Bridge] get_audiobooks failed: {e}")
            return json.dumps([])

    @pyqtSlot(int, result=str)
    def get_audiobook_reader_state(self, book_id):
        """Return saved book files/reading positions for one audiobook."""
        try:
            from app.audiobook_reader import get_state
            return json.dumps(get_state(int(book_id)))
        except Exception as e:
            print(f"[Audiobook] get_audiobook_reader_state failed: {e}")
            return json.dumps({"files": [], "files_detected": False,
                               "current_path": "", "positions": {}})

    @pyqtSlot(int, str, result=bool)
    def save_audiobook_reader_state(self, book_id, state_json):
        """Persist book files/reading positions for one audiobook."""
        try:
            from app.audiobook_reader import save_state
            state = json.loads(state_json or "{}")
            return bool(save_state(int(book_id), state if isinstance(state, dict) else {}))
        except Exception as e:
            print(f"[Audiobook] save_audiobook_reader_state failed: {e}")
            return False

    @pyqtSlot(int, result=str)
    def get_audiobook(self, book_id):
        """Return a single audiobook with chapters as JSON."""
        try:
            if book_id is None or book_id <= 0:
                return json.dumps(None)
            from app.audiobook_scanner import get_audiobook
            book = get_audiobook(book_id)
            return json.dumps(book)
        except Exception as e:
            print(f"[Bridge] get_audiobook failed: {e}")
            return json.dumps(None)

    @pyqtSlot(str)
    def scan_audiobook_folder(self, path):
        """Scan a folder for audiobooks in a background thread."""
        try:
            self._audiobook_scan_folders = [path]
            self._audiobook_scan_worker = AudiobookScanWorker([path])
            self._audiobook_scan_worker.finished.connect(self._on_audiobook_scan_done)
            self._audiobook_scan_worker.start()
        except Exception as e:
            print(f"[Bridge] scan_audiobook_folder failed: {e}")

    def _on_audiobook_scan_done(self, count):
        self.progress.emit(f"Scanned {count} audiobook(s)")
        self.player_event.emit("audiobooks-changed", {})

    @pyqtSlot(str, result=str)
    def list_book_files(self, folder_path):
        """List all book files in a folder. Returns JSON array of {path, name}."""
        try:
            from app.book_parser import list_book_files
            import json
            files = list_book_files(folder_path)
            return json.dumps(files)
        except Exception as e:
            print(f"[Bridge] list_book_files failed: {e}")
            return "[]"

    @pyqtSlot(str)
    def open_external_url(self, url):
        """Open a URL in the system default browser."""
        try:
            from app._binaries import open_with_default_app
            open_with_default_app(url)
        except Exception as e:
            print(f"[Bridge] open_external_url failed: {e}")

    @pyqtSlot(str)
    def reveal_in_file_manager(self, file_path):
        """Open a file's location in the system file manager."""
        try:
            from app._binaries import open_with_default_app
            p = Path(file_path)
            folder = p.parent if p.is_file() else p
            open_with_default_app(str(folder))
        except Exception as e:
            print(f"[Bridge] reveal_in_file_manager failed: {e}")

    @pyqtSlot()
    def scan_all_audiobook_folders(self):
        """Scan all configured audiobook folders in a background thread."""
        try:
            folders = self._config_cache.get("audiobook_folders", [])
            if not folders:
                single = self._config_cache.get("audiobook_root", "")
                if single:
                    folders = [single]
            if not folders:
                self.progress.emit("No audiobook folders configured")
                return
            self._audiobook_scan_worker = AudiobookScanWorker(folders)
            self._audiobook_scan_worker.finished.connect(self._on_audiobook_scan_done)
            self._audiobook_scan_worker.start()
        except Exception as e:
            print(f"[Bridge] scan_all_audiobook_folders failed: {e}")

    @pyqtSlot(str, result=str)
    def get_playback_position(self, file_path):
        """Get saved playback position for a file."""
        try:
            from app import playback_positions
            pos = playback_positions.get(file_path)
            return str(pos or 0)
        except Exception as e:
            print(f"[Bridge] get_playback_position failed: {e}")
            return "0"

    @pyqtSlot(int, int, int, bool)
    def save_chapter_progress(self, audiobook_id, chapter_num, position_ms, completed):
        """Persist per-chapter listening progress (chapter-relative position)."""
        try:
            from app import audiobook_progress
            audiobook_progress.set_chapter_progress(
                audiobook_id, chapter_num, position_ms, bool(completed)
            )
        except Exception as e:
            print(f"[Bridge] save_chapter_progress failed: {e}")

    @pyqtSlot(str, result=str)
    def get_book_info(self, book_path):
        """Get metadata about a book file (PDF, EPUB, etc.)."""
        try:
            from app.book_parser import get_book_info
            info = get_book_info(book_path)
            return json.dumps(info)
        except Exception as e:
            print(f"[Bridge] get_book_info failed: {e}")
            return json.dumps(None)

    @pyqtSlot(str, result=str)
    def get_book_text(self, book_path):
        """Extract text from a book file. Returns list of page texts."""
        try:
            from app.book_parser import detect_book_format, extract_text_from_pdf, extract_text_from_epub
            fmt = detect_book_format(book_path)
            if fmt == 'pdf':
                pages = extract_text_from_pdf(book_path)
            elif fmt == 'epub':
                pages = extract_text_from_epub(book_path)
            else:
                pages = []
            return json.dumps(pages)
        except Exception as e:
            print(f"[Bridge] get_book_text failed: {e}")
            return json.dumps([])

    @pyqtSlot(int, int, result=str)
    def get_book_for_audiobook(self, audiobook_id, file_index=0):
        """Find a book file (PDF/EPUB) for an audiobook by index."""
        try:
            from app.book_parser import find_book_for_audiobook
            from app.audiobook_scanner import get_audiobook
            book = get_audiobook(audiobook_id)
            if not book:
                return ""
            return find_book_for_audiobook(book['folder_path'], book.get('title', ''), file_index) or ""
        except Exception as e:
            print(f"[Bridge] get_book_for_audiobook failed: {e}")
            return ""

    @pyqtSlot(float)
    def set_audiobook_speed(self, speed):
        """Set global audiobook playback speed."""
        try:
            self._config_cache["audiobook_speed"] = speed
            if self._config_save_timer.isActive():
                self._config_save_timer.stop()
            self._config_save_timer.start()
            self._audio().set_speed(speed)
        except Exception as e:
            print(f"[Bridge] set_audiobook_speed failed: {e}")

    @pyqtSlot(result=str)
    def get_audiobook_speed(self):
        """Get global audiobook playback speed."""
        try:
            return str(self._config_cache.get("audiobook_speed", 1.0))
        except Exception as e:
            print(f"[Bridge] get_audiobook_speed failed: {e}")
            return "1"

    # ── Audiobook mpv control (3rd instance) ─────────────────────────

    def _audiobook_service(self):
        """Lazy-create the audiobook audio service."""
        if not hasattr(self, '_audiobook_svc'):
            from app.audiobook_audio_service import AudiobookAudioService
            self._audiobook_svc = AudiobookAudioService()
            # Connect signals
            self._audiobook_svc.position_changed.connect(
                lambda ms: self.player_event.emit("ab_position_changed", {"position_ms": ms})
            )
            self._audiobook_svc.state_changed.connect(
                lambda state: self.player_event.emit("ab_state_changed", {"state": state})
            )
            self._audiobook_svc.track_loaded.connect(
                lambda payload: self.player_event.emit("ab_track_loaded", payload)
            )
            self._audiobook_svc.volume_changed.connect(
                lambda v: self.player_event.emit("ab_volume_changed", {"volume": float(v)})
            )
            self._audiobook_svc.rate_changed.connect(
                lambda r: self.player_event.emit("ab_rate_changed", {"rate": float(r)})
            )
            try:
                master = float(self._audio().volume)
                self._audiobook_svc.set_volume(master * master)
            except Exception:
                pass
        return self._audiobook_svc

    # ── Internet Radio ────────────────────────────────────────────────

    def _radio_service(self):
        """Lazy-create the radio service."""
        if not hasattr(self, '_radio_svc'):
            from app.radio_service import RadioService
            self._radio_svc = RadioService()
            self._radio_svc.metadata_changed.connect(
                lambda meta: self.player_event.emit("radio_metadata", meta)
            )
            self._radio_svc.state_changed.connect(
                lambda state: self.player_event.emit("radio_state", {"state": state})
            )
            self._radio_svc.position_changed.connect(
                lambda pos_ms, behind_ms: self.player_event.emit(
                    "radio_position",
                    {"position_ms": pos_ms, "behind_ms": behind_ms}
                )
            )
        return self._radio_svc

    @pyqtSlot(str, str, result=bool)
    def play_radio_station(self, url, station_name):
        """Start playing an internet radio station."""
        try:
            svc = self._radio_service()
            # Stop music/audiobook/CD if playing
            self._stop_cd(restore_music=False)
            try:
                self._audio().stop()
            except Exception:
                pass
            try:
                self._audiobook_service().stop()
            except Exception:
                pass
            vol = self._audio().volume if hasattr(self._audio(), 'volume') else 1.0
            ok = svc.play(url, station_name, vol)
            if ok:
                self.active_mode_changed.emit("radio")
            return ok
        except Exception as e:
            print(f"[Bridge] play_radio_station failed: {e}")
            return False

    @pyqtSlot(result=bool)
    def stop_radio_station(self):
        """Stop the currently playing radio station."""
        try:
            if hasattr(self, '_radio_svc'):
                self._radio_svc.stop()
            self.active_mode_changed.emit("none")
            return True
        except Exception as e:
            print(f"[Bridge] stop_radio_station failed: {e}")
            return False

    @pyqtSlot(str)
    def set_radio_cover(self, url):
        """JS → Python: the frontend found a cover image (DuckDuckGo) for the
        current radio song/station. Push it into the radio service so the
        MPRIS widget can display it as album art."""
        try:
            self._radio_service().set_cover(url or "")
        except Exception as e:
            print(f"[Bridge] set_radio_cover failed: {e}")

    @pyqtSlot(result=bool)
    def pause_radio(self):
        """Pause the radio station (keeps mpv loaded)."""
        try:
            svc = self._radio_service()
            if svc.is_active:
                svc.pause()
                return True
            return False
        except Exception:
            return False

    @pyqtSlot(result=bool)
    def resume_radio(self):
        """Resume the paused radio station."""
        try:
            svc = self._radio_service()
            if svc.is_active:
                svc.resume()
                return True
            return False
        except Exception:
            return False

    @pyqtSlot(int, result=bool)
    def seek_radio(self, position_ms):
        """Seek the radio stream to an absolute position (ms)."""
        try:
            svc = self._radio_service()
            if svc.is_active:
                svc.seek(position_ms)
                return True
            return False
        except Exception as e:
            print(f"[Bridge] seek_radio failed: {e}")
            return False

    @pyqtSlot(result=str)
    def get_radio_favorites(self):
        """Return saved internet-radio favorites as JSON."""
        try:
            from app.radio_favorites import get_favorites
            return json.dumps(get_favorites())
        except Exception as e:
            print(f"[Radio] get_radio_favorites failed: {e}")
            return "[]"

    @pyqtSlot(str, result=bool)
    def save_radio_favorites(self, data):
        """Replace the saved radio favorites with a JSON list."""
        try:
            from app.radio_favorites import save_favorites
            items = json.loads(data or "[]")
            return bool(save_favorites(items if isinstance(items, list) else []))
        except Exception as e:
            print(f"[Radio] save_radio_favorites failed: {e}")
            return False

    @pyqtSlot(result=str)
    def get_radio_metadata(self):
        """Get current radio station metadata as JSON."""
        try:
            if hasattr(self, '_radio_svc') and self._radio_svc.is_active:
                return json.dumps(self._radio_svc.get_metadata())
            return json.dumps({"station_name": "", "station_url": "", "song": "", "artist": "", "bitrate": 0})
        except Exception as e:
            print(f"[Bridge] get_radio_metadata failed: {e}")
            return json.dumps({"station_name": "", "station_url": "", "song": "", "artist": "", "bitrate": 0})

    @pyqtSlot(str, result=str)
    def cache_radio_favicon(self, url):
        """Return the cached local path if already downloaded, otherwise start a
        background download (emitting favicon_cached(url, path) when done) and
        return ''. Never blocks the Qt main thread."""
        if not url:
            return ""
        try:
            import hashlib
            cache_dir = _RADIO_FAVICON_DIR
            cache_dir.mkdir(parents=True, exist_ok=True)
            ext = Path(url).suffix or ".jpg"
            dest = cache_dir / f"{hashlib.md5(url.encode('utf-8')).hexdigest()}{ext}"
            if dest.is_file():
                return str(dest)
        except Exception:
            return ""

        with _radio_favicon_lock:
            if url in _radio_favicon_failed:
                return ""
            if url in _radio_favicon_downloading:
                return ""
            _radio_favicon_downloading.add(url)
        threading.Thread(target=self._download_radio_favicon, args=(url,), daemon=True).start()
        return ""

    def _download_radio_favicon(self, url):
        """Background favicon download. Emits favicon_cached(url, path) on success."""
        try:
            import hashlib
            import urllib.request
            cache_dir = _RADIO_FAVICON_DIR
            cache_dir.mkdir(parents=True, exist_ok=True)
            ext = Path(url).suffix or ".jpg"
            dest = cache_dir / f"{hashlib.md5(url.encode('utf-8')).hexdigest()}{ext}"
            if not dest.is_file():
                req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Connection": "close"})
                with urllib.request.urlopen(req, timeout=10) as resp:
                    raw = resp.read()
                if not _is_image_bytes(raw):
                    raise ValueError("downloaded favicon is not an image")
                dest.write_bytes(raw)
            self.favicon_cached.emit(url, str(dest))
        except Exception:
            # Remember the failure so we don't hammer the URL on every render;
            # only retried once the weekly station recache clears the set.
            with _radio_favicon_lock:
                _radio_favicon_failed.add(url)
        finally:
            with _radio_favicon_lock:
                _radio_favicon_downloading.discard(url)

    @pyqtSlot()
    def clear_radio_favicon_failures(self):
        """Re-allow failed favicon URLs (called after the weekly station recache)."""
        with _radio_favicon_lock:
            _radio_favicon_failed.clear()

    @pyqtSlot(result=str)
    def check_radio_reachable(self):
        """Quick reachability probe for the RadioBrowser API. Returns '1'/'0'."""
        try:
            import urllib.request
            req = urllib.request.Request(
                "https://de1.api.radio-browser.info/json/stats",
                headers={"User-Agent": USER_AGENT, "Connection": "close"},
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                return "1" if 200 <= resp.status < 300 else "0"
        except Exception:
            return "0"

    @pyqtSlot(str, str, str, result=str)
    def search_radio_stations(self, query, limit=50, fetch_id=""):
        """Search RadioBrowser for stations.
        If fetch_id is provided, runs in a background thread and emits
        radio_stations_ready(fetch_id, json) when done — returns '' immediately.
        Without fetch_id, blocks and returns JSON directly (for small queries)."""
        import urllib.request, urllib.parse
        import json
        import threading

        def _build_url():
            base = "https://de1.api.radio-browser.info/json"
            params = f"limit={limit}&order=clickcount&reverse=true&hidebroken=true"
            if query:
                name = urllib.parse.quote(query)
                return f"{base}/stations/byname/{name}?{params}"
            return f"{base}/stations?{params}"

        def _fetch():
            import time
            start = time.time()
            print(f"[Radio] Starting station fetch (limit={limit})...")
            try:
                req = urllib.request.Request(_build_url(), headers={"User-Agent": USER_AGENT, "Connection": "close"})
                with urllib.request.urlopen(req, timeout=15) as resp:
                    result = resp.read().decode("utf-8")
            except Exception:
                result = "[]"
            elapsed = time.time() - start
            try:
                count = len(json.loads(result)) if result != "[]" else 0
            except Exception:
                count = 0
            print(f"[Radio] Fetched {count} stations in {elapsed:.1f}s")
            if fetch_id:
                self.radio_stations_ready.emit(fetch_id, result)
            return result

        if fetch_id:
            threading.Thread(target=_fetch, daemon=True).start()
            return ""
        else:
            return _fetch()

    @pyqtSlot(str, result=bool)
    def save_radio_stations(self, data):
        """Save station data to disk cache."""
        try:
            from pathlib import Path
            cache_dir = _RADIO_STATIONS_CACHE.parent
            cache_dir.mkdir(parents=True, exist_ok=True)
            dest = cache_dir / "radio_stations.json"
            dest.write_text(data, encoding="utf-8")
            return True
        except Exception as e:
            print(f"[Radio] Failed to save station cache: {e}")
            return False

    @pyqtSlot(result=str)
    @pyqtSlot(int, int, result=str)
    def load_radio_stations(self, limit=0, offset=0):
        """Load cached station data. Returns JSON or empty string if stale/missing.

        The parsed catalog is kept in memory (keyed by file mtime) so slicing
        is cheap. With limit > 0 only the first `limit` stations are returned
        (browse shows a fast slice); limit=0 returns the full catalog."""
        try:
            import json as _json
            import time
            cache_dir = _RADIO_STATIONS_CACHE.parent
            dest = cache_dir / "radio_stations.json"
            if not dest.is_file():
                return ""
            mtime = dest.stat().st_mtime
            age_hours = (time.time() - mtime) / 3600
            if age_hours > 168:
                print(f"[Radio] Station cache is {age_hours:.0f}h old, refetching")
                return ""
            if getattr(self, "_radio_cached_mtime", None) != mtime or getattr(self, "_radio_cached", None) is None:
                # Fast path for the browse slice: a precomputed top-N sidecar
                # avoids parsing the whole 71MB catalog just to show a slice.
                if limit and limit > 0 and offset <= 0:
                    top = cache_dir / "radio_stations.top.json"
                    if top.is_file():
                        try:
                            # Valid unless the top file is >1h OLDER than the
                            # main cache (both are written together on refresh).
                            if (mtime - top.stat().st_mtime) < 3600:
                                return top.read_text(encoding="utf-8")
                        except Exception:
                            pass
                data = dest.read_text(encoding="utf-8")
                try:
                    parsed = _json.loads(data)
                    if not isinstance(parsed, list):
                        parsed = []
                except Exception:
                    parsed = []
                self._radio_cached = parsed
                self._radio_cached_mtime = mtime
            catalog = self._radio_cached
            if limit and limit > 0:
                return _json.dumps(catalog[int(offset or 0): int(offset or 0) + int(limit)])
            return _json.dumps(catalog)
        except Exception as e:
            print(f"[Radio] Failed to load station cache: {e}")
            return ""

    @pyqtSlot(result=str)
    def needs_radio_refresh(self):
        """'1' when the station cache is stale/missing or a partial refresh is
        pending (app was closed mid-refresh)."""
        try:
            import time
            cache_dir = _RADIO_STATIONS_CACHE.parent
            partial = cache_dir / "radio_stations.refresh.jsonl"
            progress = cache_dir / "radio_stations.progress"
            main = cache_dir / "radio_stations.json"
            if partial.is_file() or progress.is_file():
                return "1"
            if not main.is_file():
                return "1"
            age_hours = (time.time() - main.stat().st_mtime) / 3600
            return "1" if age_hours > 168 else "0"
        except Exception:
            return "1"

    def _radio_catalog(self):
        """Ensure the full station catalog is parsed in memory and return it.
        Used by the cached search + genre list; the 71MB parse happens once."""
        import json as _json
        try:
            cache_dir = _RADIO_STATIONS_CACHE.parent
            dest = cache_dir / "radio_stations.json"
            if not dest.is_file():
                return []
            mtime = dest.stat().st_mtime
            if getattr(self, "_radio_cached_mtime", None) == mtime and getattr(self, "_radio_cached", None) is not None:
                return self._radio_cached
            with _radio_catalog_lock:
                if getattr(self, "_radio_cached_mtime", None) == mtime and getattr(self, "_radio_cached", None) is not None:
                    return self._radio_cached
                data = dest.read_text(encoding="utf-8")
                parsed = _json.loads(data)
                if not isinstance(parsed, list):
                    parsed = []
                self._radio_cached = parsed
                self._radio_cached_mtime = mtime
                return parsed
        except Exception:
            return []

    @pyqtSlot()
    def warm_radio_cache(self):
        """Parse the station catalog into memory in the background so cached
        searches don't block on the first query. Emits radio_warm_done when the
        parse finishes so the frontend can populate cache-derived dropdowns."""
        import threading
        if getattr(self, "_radio_warm_started", False):
            return
        self._radio_warm_started = True

        def _warm():
            self._radio_catalog()
            self.radio_warm_done.emit()

        threading.Thread(target=_warm, daemon=True).start()

    @pyqtSlot(str, str, str, result=str)
    def search_cached_radio_stations(self, query, genre, country):
        """Search the locally-cached full catalog (name/tags/country, genre,
        country) in Python and return only matches. Keeps the 74MB catalog out
        of the browser."""
        try:
            import json as _json
            catalog = self._radio_catalog()
            q = (query or "").strip().lower()
            g = (genre or "").strip().lower()
            c = (country or "").strip()
            out = []
            for s in catalog:
                if not isinstance(s, dict):
                    continue
                if q:
                    name = (s.get("name") or "").lower()
                    tags = (s.get("tags") or "").lower()
                    cnt = (s.get("country") or "").lower()
                    if q not in name and q not in tags and q not in cnt:
                        continue
                if g and g not in (s.get("tags") or "").lower():
                    continue
                if c and _norm_country(s.get("country") or "") != c:
                    continue
                out.append(s)
            return _json.dumps(out)
        except Exception as e:
            print(f"[Radio] cached search failed: {e}")
            return "[]"

    @pyqtSlot(result=str)
    def get_radio_genres(self):
        """Distinct genre tags from the cached catalog (for the filter dropdown)."""
        try:
            import json as _json
            catalog = self._radio_catalog()
            genres = set()
            for s in catalog:
                if not isinstance(s, dict):
                    continue
                for t in (s.get("tags") or "").split(","):
                    t = t.strip()
                    if t:
                        genres.add(t)
            return _json.dumps(sorted(genres, key=lambda x: x.lower()))
        except Exception as e:
            print(f"[Radio] get_radio_genres failed: {e}")
            return "[]"

    @pyqtSlot()
    def refresh_radio_stations(self):
        """Background paginated refresh of the station cache (resumable)."""
        import threading
        threading.Thread(target=self._radio_refresh_worker, daemon=True).start()

    def _radio_refresh_worker(self):
        """Fetch the full RadioBrowser catalog in 1000-station pages, appending
        each page to a JSON-lines partial file and checkpointing the offset so
        a restart resumes where it left off. On the final short page, dedupe
        and atomically promote the partial to the main cache, then emit
        radio_cache_done."""
        import json as _json
        import time as _time
        import urllib.request as _ur
        cache_dir = _RADIO_STATIONS_CACHE.parent
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
        except Exception:
            pass
        main = cache_dir / "radio_stations.json"
        partial = cache_dir / "radio_stations.refresh.jsonl"
        progress = cache_dir / "radio_stations.progress"
        batch = 1000

        def _page(offset):
            base = "https://de1.api.radio-browser.info/json"
            params = f"limit={batch}&offset={offset}&order=clickcount&reverse=true&hidebroken=true"
            url = f"{base}/stations?{params}"
            try:
                req = _ur.Request(url, headers={"User-Agent": USER_AGENT, "Connection": "close"})
                with _ur.urlopen(req, timeout=20) as resp:
                    data = resp.read().decode("utf-8")
                arr = _json.loads(data) if data and data.strip() else []
                return arr if isinstance(arr, list) else []
            except Exception:
                return None

        offset = 0
        try:
            if progress.is_file():
                try:
                    cp = _json.loads(progress.read_text(encoding="utf-8"))
                    offset = int(cp.get("offset", 0))
                except Exception:
                    offset = 0
            if not partial.is_file():
                partial.write_text("", encoding="utf-8")
        except Exception:
            offset = 0
            try:
                partial.write_text("", encoding="utf-8")
            except Exception:
                pass

        try:
            while True:
                page = _page(offset)
                if page is None:
                    print("[Radio] cache refresh paused (network error); will resume next launch")
                    return
                if page:
                    lines = "\n".join(_json.dumps(s, ensure_ascii=False) for s in page)
                    with open(partial, "a", encoding="utf-8") as f:
                        f.write(lines)
                        f.write("\n")
                offset += len(page)
                try:
                    progress.write_text(_json.dumps({"offset": offset}), encoding="utf-8")
                except Exception:
                    pass
                if len(page) < batch:
                    break

            stations = []
            seen = set()
            try:
                with open(partial, "r", encoding="utf-8") as f:
                    for line in f:
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            obj = _json.loads(line)
                        except Exception:
                            continue
                        if not isinstance(obj, dict):
                            continue
                        uid = obj.get("stationuuid") or obj.get("url") or ""
                        if uid and uid in seen:
                            continue
                        if uid:
                            seen.add(uid)
                        stations.append(obj)
            except Exception:
                pass

            tmp = cache_dir / "radio_stations.json.tmp"
            try:
                tmp.write_text(_json.dumps(stations), encoding="utf-8")
                import os as _os
                _os.replace(str(tmp), str(main))
            except Exception as e:
                print(f"[Radio] failed to finalize cache: {e}")
            # Precompute the browse slice sidecar (small, no full parse needed).
            try:
                (cache_dir / "radio_stations.top.json").write_text(
                    _json.dumps(stations[:100]), encoding="utf-8"
                )
            except Exception:
                pass
            for f in (partial, progress):
                try:
                    f.unlink(missing_ok=True)
                except Exception:
                    pass
            print(f"[Radio] station cache refreshed: {len(stations)} stations")
            # Warm the in-memory parse with the freshly built list.
            self._radio_cached = stations
            try:
                self._radio_cached_mtime = main.stat().st_mtime
            except Exception:
                self._radio_cached_mtime = None
            try:
                self.radio_cache_done.emit()
            except Exception:
                pass
        except Exception as e:
            print(f"[Radio] cache refresh failed: {e}")

    @pyqtSlot(str, str, str, result=str)
    def search_radio_by_tag(self, tag, country="", name=""):
        """Search RadioBrowser by genre tag, country, and/or station name.
        Returns JSON array of up to 50 stations.
        Combines all provided filters into a single search query."""
        import urllib.request, urllib.parse
        import json
        try:
            base = "https://de1.api.radio-browser.info/json"
            params = "limit=50&order=clickcount&reverse=true&hidebroken=true"

            if name:
                name_enc = urllib.parse.quote(name)
                url = f"{base}/stations/byname/{name_enc}?{params}"
                if tag: url += f"&tagexact={urllib.parse.quote(tag)}"
                if country: url += f"&country={urllib.parse.quote(country)}"
            elif tag and country:
                tag_enc = urllib.parse.quote(tag)
                country_enc = urllib.parse.quote(country)
                url = f"{base}/stations/bytagexact/{tag_enc}?country={country_enc}&{params}"
            elif country:
                country_enc = urllib.parse.quote(country)
                url = f"{base}/stations/bycountry/{country_enc}?{params}"
            elif tag:
                tag_enc = urllib.parse.quote(tag)
                url = f"{base}/stations/bytagexact/{tag_enc}?{params}"
            else:
                url = f"{base}/stations?{params}"
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Connection": "close"})
            with urllib.request.urlopen(req, timeout=15) as resp:
                return resp.read().decode("utf-8")
        except Exception as e:
            return '[]'

    @pyqtSlot(result=str)
    def get_radio_countries(self):
        """Distinct country names from the cached catalog (for the filter
        dropdown). Returns [] until the catalog is warmed, then repopulates
        via radio_warm_done."""
        try:
            import json as _json
            catalog = self._radio_catalog()
            countries = {}
            for s in catalog:
                if not isinstance(s, dict):
                    continue
                c = (s.get("country") or "").strip()
                if not c:
                    continue
                n = _norm_country(c)
                if n and n not in countries:
                    countries[n] = 1
            return _json.dumps(sorted(countries.keys(), key=lambda x: x.lower()))
        except Exception as e:
            print(f"[Radio] get_radio_countries failed: {e}")
            return '[]'

    @pyqtSlot(result=str)
    def get_radio_tags(self):
        """Fetch all tags (genres) from RadioBrowser. Returns JSON array."""
        import urllib.request
        try:
            url = "https://de1.api.radio-browser.info/json/tags"
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Connection": "close"})
            with urllib.request.urlopen(req, timeout=15) as resp:
                return resp.read().decode("utf-8")
        except Exception as e:
            print(f"[Bridge] get_radio_tags failed: {e}")
            return '[]'

    # ── Book conversion (PDF/EPUB → HTML) ───────────────────────────

    @pyqtSlot(int, str, int)
    def start_book_conversion(self, book_id, source_path, file_index=0):
        """Start HTML conversion in background thread (import-batch priority)."""
        try:
            from app.book_converter import start_background_conversion
            start_background_conversion(book_id, source_path, priority=False, file_index=file_index)
        except Exception as e:
            print(f"[Bridge] start_book_conversion failed: {e}")

    @pyqtSlot(int, str, int)
    def start_book_conversion_priority(self, book_id, source_path, file_index=0):
        """Start HTML conversion — user-open priority (bypasses import limit)."""
        try:
            from app.book_converter import start_background_conversion
            start_background_conversion(book_id, source_path, priority=True, file_index=file_index)
        except Exception as e:
            print(f"[Bridge] start_book_conversion_priority failed: {e}")

    @pyqtSlot(str, int, result=str)
    def get_book_html_path(self, book_id, file_index=0):
        """Get the cached HTML path for a book, or empty string if not ready."""
        try:
            from app.book_converter import get_cached_html
            return get_cached_html(book_id, file_index) or ""
        except Exception as e:
            print(f"[Bridge] get_book_html_path failed: {e}")
            return ""

    @pyqtSlot(str, str, int, result=bool)
    def is_book_cache_valid(self, book_id, source_path, file_index=0):
        """Check if the cached EPUB is still valid (source hasn't changed)."""
        try:
            if not book_id:
                return False
            from app.book_converter import is_cache_valid
            return is_cache_valid(book_id, source_path, file_index)
        except Exception as e:
            print(f"[Bridge] is_book_cache_valid failed: {e}")
            return False

    @pyqtSlot(int, int, result=str)
    def get_book_conversion_status(self, book_id, file_index=0):
        """Check if a book conversion is in progress, complete, or not started.
        Returns: 'converting', 'done', or 'none'"""
        try:
            from app.book_converter import get_html_path, get_meta_path
            html_path = get_html_path(book_id, file_index)
            meta_path = get_meta_path(book_id, file_index)
            if not html_path.exists():
                # No HTML file — check if meta exists (conversion in progress or failed)
                if meta_path.exists():
                    return "done"  # meta exists but html doesn't — conversion failed
                return "none"  # no conversion started
            # HTML file exists — check if meta is newer (recent conversion)
            if meta_path.exists():
                import json, time
                meta = json.loads(meta_path.read_text())
                conv_date = meta.get("conversion_date", 0)
                if time.time() - conv_date < 300:  # converted within last 5 minutes
                    return "done"
            return "done"  # HTML exists, consider it done
        except Exception as e:
            print(f"[Bridge] get_book_conversion_status failed: {e}")
            return "none"

    @pyqtSlot()
    def start_audiobook_mode(self):
        """Create audiobook mpv and pause music."""
        try:
            self._stop_cd(restore_music=False)
            self._audio().pause()
            self._audiobook_service().start()
            self.active_mode_changed.emit("audiobook")
        except Exception as e:
            print(f"[Bridge] start_audiobook_mode failed: {e}")

    @pyqtSlot()
    def stop_audiobook_mode(self):
        """Destroy audiobook mpv and resume music."""
        try:
            self._audiobook_service().stop()
            self.active_mode_changed.emit("none")
        except Exception as e:
            print(f"[Bridge] stop_audiobook_mode failed: {e}")

    @pyqtSlot(str, int)
    def audiobook_load(self, file_path, start_ms=0):
        """Load a chapter into the audiobook mpv."""
        try:
            self._audiobook_service().load(file_path, start_ms)
        except Exception as e:
            print(f"[Bridge] audiobook_load failed: {e}")

    @pyqtSlot()
    def audiobook_play(self):
        try:
            self._audiobook_service().play()
        except Exception as e:
            print(f"[Bridge] audiobook_play failed: {e}")

    @pyqtSlot()
    def audiobook_pause(self):
        try:
            self._audiobook_service().pause()
        except Exception as e:
            print(f"[Bridge] audiobook_pause failed: {e}")

    @pyqtSlot(int)
    def audiobook_seek(self, position_ms):
        try:
            self._audiobook_service().seek(position_ms)
        except Exception as e:
            print(f"[Bridge] audiobook_seek failed: {e}")

    @pyqtSlot(float)
    def audiobook_set_speed(self, speed):
        try:
            self._audiobook_service().set_speed(speed)
        except Exception as e:
            print(f"[Bridge] audiobook_set_speed failed: {e}")

    @pyqtSlot(float)
    def audiobook_set_volume(self, volume):
        try:
            linear = max(0.0, min(1.0, float(volume)))
            self._audiobook_service().set_volume(linear)
            tapered = linear ** 0.5
            self._audio().set_volume(tapered)
            svc = self._radio_service()
            if svc.is_active:
                svc.set_volume(tapered)
        except Exception as e:
            print(f"[Bridge] audiobook_set_volume failed: {e}")

    @pyqtSlot(result=str)
    def get_audiobook_volume(self):
        """Return the current audiobook volume (0.0 to 1.0) as a string."""
        try:
            return str(self._audiobook_service().get_volume())
        except Exception as e:
            print(f"[Bridge] get_audiobook_volume failed: {e}")
            return "0.5"

    @pyqtSlot()
    def resume_music(self):
        """Resume music playback."""
        try:
            self._audio().play()
        except Exception as e:
            print(f"[Bridge] resume_music failed: {e}")

    @pyqtSlot()
    def pause_music(self):
        """Pause music playback."""
        try:
            self._audio().pause()
        except Exception as e:
            print(f"[Bridge] pause_music failed: {e}")

    @pyqtSlot(int, str, str, str)
    @pyqtSlot(int, str, str, str, float, str, str)
    def update_audiobook(self, book_id, title, author, series, book_number, description, cover_art=''):
        """Update audiobook metadata from the edit modal."""
        try:
            from app.audiobook_scanner import update_audiobook
            update_audiobook(book_id, title, author, series, book_number, description, cover_art)
        except Exception as e:
            print(f"[Bridge] update_audiobook failed: {e}")

    @pyqtSlot(int)
    def delete_audiobook(self, book_id):
        """Delete an audiobook and its chapters."""
        try:
            from app.audiobook_scanner import delete_audiobook
            delete_audiobook(book_id)
            self.player_event.emit("audiobooks-changed", {})
        except Exception as e:
            print(f"[Bridge] delete_audiobook failed: {e}")

    @pyqtSlot(str, result=int)
    def remove_folder_audiobooks(self, folder_path):
        """Delete all audiobooks under a folder path."""
        try:
            from app.audiobook_scanner import remove_folder_audiobooks
            count = remove_folder_audiobooks(folder_path)
            self.player_event.emit("audiobooks-changed", {})
            return count
        except Exception as e:
            print(f"[Bridge] remove_folder_audiobooks failed: {e}")
            return 0

    # ── Bookmarks ──────────────────────────────────────────────────────

    @pyqtSlot(int, int, str, str, str, int, result=int)
    def save_bookmark(self, audiobook_id, file_index, para_id, name, notes, sort_order):
        """Save a bookmark. Returns the bookmark ID."""
        try:
            from app.audiobook_scanner import save_bookmark
            return save_bookmark(audiobook_id, file_index, para_id, name, notes, sort_order)
        except Exception as e:
            print(f"[Bridge] save_bookmark failed: {e}")
            return 0

    @pyqtSlot(int, int, result=str)
    def get_bookmarks(self, audiobook_id, file_index):
        """Get all bookmarks for an audiobook and file index. Returns JSON array."""
        try:
            from app.audiobook_scanner import get_bookmarks
            import json
            return json.dumps(get_bookmarks(audiobook_id, file_index))
        except Exception as e:
            print(f"[Bridge] get_bookmarks failed: {e}")
            return "[]"

    @pyqtSlot(int, str, str)
    def update_bookmark_notes(self, bookmark_id, name, notes):
        """Update name and notes for a bookmark."""
        try:
            from app.audiobook_scanner import update_bookmark_notes
            update_bookmark_notes(bookmark_id, name, notes)
        except Exception as e:
            print(f"[Bridge] update_bookmark_notes failed: {e}")

    @pyqtSlot(int)
    def delete_bookmark(self, bookmark_id):
        """Delete a bookmark by ID."""
        try:
            from app.audiobook_scanner import delete_bookmark
            delete_bookmark(bookmark_id)
        except Exception as e:
            print(f"[Bridge] delete_bookmark failed: {e}")

    @pyqtSlot(str, result=bool)
    def set_audiobook_folders(self, folders_json):
        """Set the list of audiobook folders."""
        try:
            folders = json.loads(folders_json) if folders_json else []
            self._config_cache["audiobook_folders"] = folders
            if self._config_save_timer.isActive():
                self._config_save_timer.stop()
            self._config_save_timer.start()
            # Update audio service
            self._audio().set_audiobook_folders(folders)
            return True
        except Exception as e:
            print(f"[Bridge] set_audiobook_folders failed: {e}")
            return False

    @pyqtSlot(result=str)
    def get_audiobook_folders(self):
        """Return the list of audiobook folders as JSON."""
        try:
            from app.audiobook_scanner import get_audiobook_folders
            folders = get_audiobook_folders()
            return json.dumps(folders)
        except Exception as e:
            print(f"[Bridge] get_audiobook_folders failed: {e}")
            return json.dumps([])

    def shutdown_workers(self):
        """Wait for all background workers to finish cleanly."""
        workers = getattr(self, '_import_workers', [])
        for w in workers:
            if w.isRunning():
                w.cancel_event.set()
                w.quit()
                w.wait(2000)
        try:
            if hasattr(self, '_radio_svc') and self._radio_svc.is_active:
                self._radio_svc.stop()
        except Exception:
            pass
        try:
            if hasattr(self, '_audiobook_svc') and self._audiobook_svc.is_active:
                self._audiobook_svc.stop()
        except Exception:
            pass
        try:
            if hasattr(self, '_cd_svc') and self._cd_svc.is_active:
                self._cd_svc.stop()
        except Exception:
            pass
        try:
            from app.cd.stream import get_stream
            get_stream().stop()
        except Exception:
            pass
        try:
            if self._cd_rip_cancel is not None:
                self._cd_rip_cancel.set()
        except Exception:
            pass
        try:
            if self._cd_backup_cancel is not None:
                self._cd_backup_cancel.set()
        except Exception:
            pass
