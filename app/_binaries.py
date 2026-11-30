"""Bundled binary resolution.

The packaged (PyInstaller/AppImage) app ships its own copies of external
tools (mpv, ffmpeg, ffprobe). In dev mode those aren't present, so we fall
back to the system's copy on PATH - which keeps development unchanged.

Lookup order for a tool:
    1. <NAME>_BIN env override (dev/testing)
    2. $APPDIR/usr/bin/<name>      (AppImage runtime mount)
    3. $APPDIR/<name>              (AppImage, alternate layout)
    4. sys._MEIPASS/<name>         (PyInstaller one-folder root)
    5. next to the running executable (AppDir usr/bin / one-dir layout)
    6. bare name on PATH (system copy / dev)

Returns a bare name string when nothing bundled is found so callers can pass
it straight into subprocess and let the OS resolve PATH as before.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path


def _bundled_candidates(name: str) -> list[Path]:
    candidates: list[Path] = []

    appdir = os.environ.get("APPDIR")
    if appdir:
        candidates.append(Path(appdir) / "usr" / "bin" / name)
        candidates.append(Path(appdir) / name)

    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidates.append(Path(meipass) / name)

    try:
        exe_dir = Path(sys.executable).resolve().parent
        candidates.append(exe_dir / name)
    except Exception:
        pass

    return candidates

def clean_env() -> dict:
    """Environment for child subprocesses (mpv, Auto-Time workers, probes).

    The frozen app sets LD_LIBRARY_PATH to its bundled _internal dir, whose
    libstdc++ may be OLDER than what host libraries (e.g. libjack) need on
    other machines. Stripping it lets children resolve their own bundled libs
    via RUNPATH plus the host's system libs, so bundled tools work on any
    host regardless of the build machine.
    """
    return {k: v for k, v in os.environ.items() if k.upper() != "LD_LIBRARY_PATH"}


def resolve_bin(name: str, env_override: str | None = None) -> str:
    """Return a usable path for the given tool, preferring a bundled copy.

    env_override (e.g. "MPV_BIN") wins first, then bundled copies, then PATH.
    """
    if env_override:
        override = os.environ.get(env_override)
        if override:
            return override

    for cand in _bundled_candidates(name):
        try:
            if cand.is_file() and os.access(cand, os.X_OK):
                return str(cand)
        except OSError:
            continue

    return name


def resolve_python() -> str:
    """Resolve the Python interpreter to run Auto-Time worker subprocesses.

    In a packaged app this is a bundled helper Python runtime; in dev it's the
    interpreter that launched the app (the project venv)."""
    for cand in _bundled_candidates("python"):
        try:
            if cand.is_file() and os.access(cand, os.X_OK):
                return str(cand)
        except OSError:
            continue
    # Also look for platform-named bundled pythons (python3.x)
    try:
        exe_dir = Path(sys.executable).resolve().parent
        for cand in sorted(exe_dir.glob("python*")):
            if cand.is_file() and os.access(cand, os.X_OK):
                return str(cand)
    except Exception:
        pass
    if getattr(sys, "frozen", False):
        return str(Path(sys.executable).resolve())
    return sys.executable


def auto_time_venv_dir() -> Path:
    """Per-user on-demand Auto-Time venv ($XDG_DATA_HOME/Aria/auto-time-venv)."""
    from app.paths import AUTO_TIME_VENV_DIR
    return AUTO_TIME_VENV_DIR


def auto_time_site_packages() -> Path:
    """The real, mount-independent site-packages dir of the on-demand Auto-Time venv.

    Unlike the venv's bin/python (a symlink into the AppImage mount, whose
    path changes every launch and dangles afterwards), this directory is a
    stable per-user path that persists across launches. Auto-Time probes/workers run
    the standalone Python with this on PYTHONPATH (see auto_time_env)."""
    return auto_time_venv_dir() / (
        f"lib/python{sys.version_info.major}.{sys.version_info.minor}/site-packages"
    )


def auto_time_env() -> dict:
    """Environment for Auto-Time subprocesses: clean (no bundled LD_LIBRARY_PATH),
    with the on-demand Auto-Time packages on PYTHONPATH. Callers pass -s (no user
    site) so a stray torch in ~/.local can never fake an installation.
    Mount-independent, so the AppImage's changing mount path can never break
    package resolution."""
    env = clean_env()
    env.pop("PYTHONPATH", None)
    env["PYTHONPATH"] = str(auto_time_site_packages())
    # Third-party packages (e.g. audio-separator) locate bundled tools via
    # PATH, not resolve_bin(). The launcher normally exports the mount's
    # usr/bin onto PATH already; this covers spawn paths that bypass it.
    try:
        ff = Path(resolve_bin("ffmpeg"))
        if ff.is_file():
            fdir = str(ff.parent)
            if fdir not in env.get("PATH", "").split(os.pathsep):
                env["PATH"] = fdir + os.pathsep + env.get("PATH", "")
    except Exception:
        pass
    return env


def resolve_auto_time_python() -> str:
    """Return the interpreter that runs Auto-Time probes/workers.

    Always prefer the CURRENT bundled/dev interpreter and let auto_time_env() put the
    Auto-Time site-packages on PYTHONPATH. The on-demand venv's bin/python is a
    symlink into the ephemeral AppImage mount: it changes every launch and
    dangles after a restart, which made probes report "not installed" and
    re-show the setup screen even though the packages were intact.

    The venv itself is still used for pip installs/uninstalls via
    ensure_auto_time_venv(). Fall back to its interpreter only if the current one is
    somehow unavailable.
    """
    py = resolve_python()
    try:
        if py and Path(py).is_file():
            return py
    except OSError:
        pass
    venv_py = auto_time_venv_dir() / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if venv_py.is_file():
        return str(venv_py)
    return py


def ensure_auto_time_venv() -> str:
    """Make sure the on-demand Auto-Time venv exists and return its Python.

    In dev mode this is a no-op (the running project venv already has the Auto-Time
    stack). In packaged builds it creates $XDG_DATA_HOME/Aria/auto-time-venv from
    the bundled helper Python on first use, or repairs a broken interpreter
    link in place (keeping site-packages) when the venv already exists."""
    if not getattr(sys, "frozen", False):
        return sys.executable

    def _venv_python():
        return auto_time_venv_dir() / ("Scripts/python.exe" if os.name == "nt" else "bin/python")

    def _recreate(preserve_site):
        # The venv's bin/python is a symlink into the AppImage mount, whose
        # path changes every launch; after a restart it dangles even though
        # site-packages is perfectly good. The old behavior wiped the WHOLE
        # venv here, forcing a multi-GB torch redownload on every legitimate
        # installer rerun. Rebuild the interpreter links instead and keep
        # downloaded packages; full wipe is a last resort for a tree that is
        # broken beyond its interpreter link.
        try:
            import shutil as _shutil
            if preserve_site and auto_time_venv_dir().is_dir():
                _shutil.rmtree(
                    auto_time_venv_dir() / ("Scripts" if os.name == "nt" else "bin"),
                    ignore_errors=True)
                cfg = auto_time_venv_dir() / "pyvenv.cfg"
                if cfg.is_symlink() or cfg.is_file():
                    cfg.unlink()
            else:
                _shutil.rmtree(auto_time_venv_dir(), ignore_errors=True)
            subprocess.run([resolve_python(), "-m", "venv", str(auto_time_venv_dir())],
                           check=False)
        except Exception:
            pass

    py = _venv_python()
    if not py.is_file():
        _recreate(preserve_site=True)
        py = _venv_python()
    if not py.is_file():
        _recreate(preserve_site=False)
        py = _venv_python()
    if py.is_file():
        return str(py)
    return resolve_python()


def worker_script(name: str) -> str:
    """Locate an Auto-Time worker .py script. In packaged builds the scripts are
    bundled as data next to the helper Python; in dev they live in app/."""
    dev_path = Path(__file__).resolve().parent / name
    for base in (getattr(sys, "_MEIPASS", None),):
        if base:
            cand = Path(base) / name
            if cand.is_file():
                return str(cand)
    try:
        exe_dir = Path(sys.executable).resolve().parent
        cand = exe_dir / name
        if cand.is_file():
            return str(cand)
    except Exception:
        pass
    return str(dev_path)


def open_with_default_app(target: str) -> None:
    """Open a file, folder, or URL with the system default handler.

    Spawned via subprocess with a CLEAN environment. QDesktopServices would
    spawn the host handler (kde-open/xdg-open) via Qt's QProcess, which
    inherits the frozen app's bundled LD_LIBRARY_PATH — making the handler
    load the bundled, older libstdc++ and die with missing GLIBCXX symbols on
    any machine whose system Qt is newer than the build's toolchain.
    """
    cmd = resolve_bin("xdg-open", "XDG_OPEN_BIN")
    try:
        subprocess.Popen(
            [cmd, target],
            env=clean_env(),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except Exception as e:
        print(f"[open] failed to open {target!r} with {cmd}: {e}")
