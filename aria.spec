# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec for Aria Desktop.

Bundles ONLY the core app (Python + audio libraries) — NO PyQt6/Qt inside the
frozen image. The heavy Auto-Time stack and the Qt runtime are kept out of the
PyInstaller bundle:
  - Auto-Time:      ~/.local/share/Aria/auto-time-venv      (on demand, first Auto-Time use)
  - Qt:      usr/lib/qt-runtime               (PINNED, bundled in the AppDir
             by build_appimage.sh) with a per-user on-demand fallback at
             ~/.local/share/Aria/qt-runtime.
The launcher (packaging/AppRun) selects the Qt runtime and verifies it with
`Aria --check-qt` before starting the app.

All source paths are resolved against SPECPATH (the spec's own directory) so
the build works regardless of the current working directory.
"""

import os

block_cipher = None

_SP = os.path.abspath(SPECPATH)

# Frontend + worker scripts + icons, bundled under sys._MEIPASS.
# Note: the Vite frontend lives in ./dist (built with `npm run build`).
# PyInstaller's own output is redirected to build/pyinstaller/dist via the
# --distpath flag so it never collides with the frontend's dist/ dir.
datas = [
    (os.path.join(_SP, "dist"), "dist"),        # frontend -> _MEIPASS/dist
    (os.path.join(_SP, "app", "_sep_worker.py"), "."),   # Auto-Time worker scripts
    (os.path.join(_SP, "app", "_asr_worker.py"), "."),
    (os.path.join(_SP, "app", "genre_attrs.csv"), "app"),
    (os.path.join(_SP, "app", "test_audio"), "test_audio"),  # BPM/key calibration file
    (os.path.join(_SP, "icons"), "icons"),      # -> _MEIPASS/icons
    (os.path.join(_SP, "sounds"), "sounds"),    # completion cue wavs (play_sound)
    (os.path.join(_SP, "LICENSE"), "."),        # About > View License
]

# Modules imported lazily (inside functions) that PyInstaller's static
# analysis won't pick up. These are all CORE deps (not Auto-Time, not Qt).
hiddenimports = [
    "soundfile",
    "jeepney",
    "ddgs",
    "app.cd.detect",
    "app.cd.discid",
    "app.cd.metadata",
    "app.cd.metadata_cache",
    "app.cd.cdtext",
    "app.cd.data_disc",
    "app.cd.overrides",
    "app.cd.backup",
    "app.cd.burn",
    "app.cd.audio_burn",
    "app.convert",
    "app.cd.mp3_cd",
    "app.app_backup",
    "app.radio_favorites",
    "app.audiobook_reader",
    "app.cd.player",
    "app.cd.restore",
    "app.cd.stream",
    "app.cd.rip",
    "app.open_files",
    "app.diagnostics",
    "app.updater",
    "app.autostart",
    # Book/PDF conversion deps are imported lazily inside extractors.
    "fitz",
    "pymupdf",
    "PIL.Image",
    "PIL.ImageOps",
    "mammoth",
    "PyPDF2",
    # Stdlib modules that the external PyQt6 package imports at runtime
    # (e.g. PyQt6/__init__.py calls __import__('pkgutil')). The frozen app
    # must have them bundled even though PyQt6 itself is never bundled.
    "pkgutil",
    "sysconfig",
]

# PyMuPDF exposes its native module through several submodules; collect them
# explicitly because the PDF extractor imports fitz lazily.
try:
    from PyInstaller.utils.hooks import collect_submodules
    hiddenimports += collect_submodules("fitz")
    hiddenimports += collect_submodules("pymupdf")
except Exception:
    pass

# Heavy Auto-Time deps that must NOT be bundled — they are installed on-demand.
excludes = [
    # PyQt6/Qt — installed on-demand into the per-user qt-runtime dir by
    # packaging/AppRun. Never bundled. main.py activates the runtime via
    # app.qt_runtime.apply_runtime() before any PyQt6 import.
    "PyQt6",
    "PyQt6.QtCore",
    "PyQt6.QtGui",
    "PyQt6.QtWidgets",
    "PyQt6.QtNetwork",
    "PyQt6.QtWebEngineWidgets",
    "PyQt6.QtWebEngineCore",
    "PyQt6.QtWebChannel",
    # _crypt is deprecated (Python 3.12) / removed (3.13). On glibc 2.34+
    # (Fedora 36+) libcrypt.so.1 no longer exists as a standalone file;
    # bundling the module triggers a linuxdeploy "Could not find dependency"
    # error with no runtime cost (Aria never uses the crypt module).
    "_crypt",
    # librosa + its heavy numeric stack (numba/llvmlite/scipy). BPM/key
    # detection degrades gracefully when librosa is absent (library.py).
    "librosa",
    "numba",
    "llvmlite",
    "scipy",
    "sklearn",
    "audioread",
    "joblib",
    # Auto-Time stack
    "torch",
    "torchaudio",
    "torchvision",
    "torchmetrics",
    "transformers",
    "qwen_asr",
    "qwen_omni_utils",
    "nemo_toolkit",
    "demucs",
    "audio_separator",
    "onnxruntime",
    "faster_whisper",
    "pytorch_lightning",
    "lightning",
    "lhotse",
    "kaldi_python_io",
    "tensorboard",
    "optuna",
    "peft",
    "datasets",
    "webdataset",
    "mediapy",
    "nagisa",
    "hydra",
    "hydra_core",
    "openunmix",
    "einops",
    "resampy",
    "diffq",
    "ml_collections",
    "julius",
    "lameenc",
    "dora_search",
    "rotary_embedding_torch",
    "samplerate",
]

a = Analysis(
    [os.path.join(_SP, "main.py")],
    pathex=[],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[os.path.join(_SP, "packaging", "runtime_hooks", "null_streams.py")],
    excludes=excludes,
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="Aria",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.zipfiles,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name="Aria",
)
