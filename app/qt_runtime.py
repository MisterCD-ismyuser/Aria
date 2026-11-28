"""Hybrid Qt runtime for Aria.

The frozen Aria-core does not embed PyQt6/Qt; the Qt stack lives in a runtime
directory chosen at launch by packaging/AppRun:

  * the PINNED copy bundled inside the AppImage
    (usr/lib/qt-runtime) — the self-contained default, no download; or
  * a per-user copy (~/.local/share/Aria/qt-runtime) pip-installed from PyPI
    by packaging/qt_install.py as a fallback when a kernel/driver update
    breaks the bundled one.

The launcher picks one and exports it as ARIA_QT_RUNTIME; runtime_dir() honors
that. This module is imported from main.py BEFORE any PyQt6 import so the
chosen runtime's layout is prepended to sys.path and the app loads it. Markers
(.known_good, ...) always go to the writable per-user dir (state_dir()), never
into the read-only bundle. In dev mode (unfrozen) apply_runtime() is a no-op
and the repo venv is used as usual.
"""

from __future__ import annotations

import logging
import os
import socket
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

logger = logging.getLogger(__name__)

# System library directories where glibc compat symlinks (libpthread.so.0 etc.)
# live on various distros. The Qt runtime's .so files need these at dlopen time.
_SYSTEM_LIB_DIRS = (
    "/lib64",
    "/usr/lib64",
    "/lib/x86_64-linux-gnu",
    "/usr/lib/x86_64-linux-gnu",
    "/lib",
    "/usr/lib",
)


def runtime_dir() -> Path:
    """The Qt runtime directory the app should LOAD.

    The launcher selects the runtime (bundled in the AppImage, or a per-user
    on-demand copy) and exports it as ARIA_QT_RUNTIME; honor that. When unset
    (dev mode, or the app launched directly), fall back to the per-user
    qt-runtime dir.
    """
    env = os.environ.get("ARIA_QT_RUNTIME")
    if env:
        return Path(env)
    from app.paths import DATA_DIR  # light import; no PyQt6
    return DATA_DIR / "qt-runtime"


def state_dir() -> Path:
    """Always-writable dir for runtime markers (.known_good, ...).

    Distinct from runtime_dir(): the CHOSEN runtime may be the read-only copy
    bundled inside the AppImage, but markers must be writable, so they always
    live in the per-user data dir.
    """
    from app.paths import DATA_DIR  # light import; no PyQt6
    return DATA_DIR / "qt-runtime"


def runtime_version() -> str | None:
    """The installed runtime Qt version (from the .version marker), if any."""
    marker = runtime_dir() / ".version"
    try:
        if marker.is_file():
            return marker.read_text().strip() or None
    except OSError:
        pass
    return None


def _ensure_library_path(rt: Path) -> None:
    """Add the Qt runtime and system lib dirs to LD_LIBRARY_PATH.

    The Qt runtime is installed outside the AppImage at ~/.local/share/Aria/qt-runtime/.
    When PyQt6 loads from there, the dynamic linker needs to find:
      1. Qt6's own .so files (in rt/PyQt6/Qt6/lib/)
      2. System glibc compat libs like libpthread.so.0 (in /lib64/, /usr/lib64/, etc.)

    Without this, the linker only searches the AppImage's LD_LIBRARY_PATH and fails
    with "libpthread.so.0: cannot open shared object file" on openSUSE/Fedora/glibc
    2.34+ systems where libpthread is merged into libc.
    """
    current = os.environ.get("LD_LIBRARY_PATH", "")
    parts = [p for p in current.split(":") if p]

    # The Qt runtime's own lib directory (Qt6 .so files live here).
    qt_lib = rt / "PyQt6" / "Qt6" / "lib"
    if qt_lib.is_dir():
        qt_str = str(qt_lib)
        if qt_str not in parts:
            parts.insert(0, qt_str)

    # The runtime dir itself (PyQt6 .so files).
    rt_str = str(rt)
    if rt_str not in parts:
        parts.insert(0, rt_str)

    # System library directories — glibc compat symlinks (libpthread.so.0 →
    # libc.so.6) live here on openSUSE, Fedora, Arch, etc.
    for d in _SYSTEM_LIB_DIRS:
        if os.path.isdir(d) and d not in parts:
            parts.append(d)

    # The bundled python-build-standalone lib dir (contains libpthread.so.0 etc.
    # for the bundled Python — also usable by the Qt runtime's dlopen chain).
    # _MEIPASS points to _internal/ inside usr/bin/; python-standalone is at
    # usr/lib/python-standalone/ — so we go ../../ from _MEIPASS.
    #
    # These AppImage-bundled dirs are APPENDED (not prepended): the AppImage's
    # usr/lib contains build-machine copies of host libraries (e.g.
    # libsystemd.so.0). Putting them ahead of the system dirs makes host
    # binaries load the older bundled copies and fail with
    # "version `LIBSYSTEMD_254' not found" — which breaks the launcher's own
    # `cat`/`tee`/`uname` (and pip) and stops Aria from decoding its probe
    # output. The bundled copies are only a fallback, so they belong last.
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        meipass_path = Path(meipass)
        for sub in ("../../lib/python-standalone/lib", "../../lib", "../lib"):
            candidate = (meipass_path / sub).resolve()
            if candidate.is_dir():
                cstr = str(candidate)
                if cstr not in parts:
                    parts.append(cstr)

    os.environ["LD_LIBRARY_PATH"] = ":".join(parts)
    print(f"[qt-runtime] LD_LIBRARY_PATH={os.environ['LD_LIBRARY_PATH']}", flush=True)

    # ── libpthread.so.0 compat symlink (glibc 2.34+ merge) ─────────
    # On glibc 2.34+, libpthread was merged into libc. The compat symlink
    # (libpthread.so.0 -> libc.so.6) should exist in /lib64/ but is missing
    # on some distros (openSUSE). If missing, create a symlink in the runtime
    # dir so PyQt6 can find it via LD_LIBRARY_PATH.
    libpthread_found = False
    search = parts + [str(qt_lib)] if qt_lib.is_dir() else parts
    for d in search:
        if (Path(d) / "libpthread.so.0").exists():
            libpthread_found = True
            break
    if not libpthread_found:
        # Find libc.so.6 — the actual library libpthread forwards to.
        libc_path = None
        for d in list(search) + list(_SYSTEM_LIB_DIRS):
            candidate = Path(d) / "libc.so.6"
            if candidate.exists():
                libc_path = candidate
                break
        if libc_path:
            # Always writable: the active runtime (rt) may be the READ-ONLY
            # copy bundled inside the AppImage; markers/compat state must not
            # be written there.
            symlink_dir = state_dir() / "compat"
            symlink_dir.mkdir(exist_ok=True)
            symlink = symlink_dir / "libpthread.so.0"
            if not symlink.exists():
                symlink.symlink_to(libc_path)
            print(f"[qt-runtime] Created {symlink} -> {libc_path}", flush=True)
            compat_str = str(symlink_dir)
            if compat_str not in parts:
                parts.insert(0, compat_str)
                os.environ["LD_LIBRARY_PATH"] = f"{compat_str}:{os.environ['LD_LIBRARY_PATH']}"
        else:
            print("[qt-runtime] WARNING: neither libpthread.so.0 nor libc.so.6 found", flush=True)

    # ── libgthread-2.0.so.0 compat shim ────────────────────────────
    # Modern glib merged g_thread_* into libglib-2.0 and some distros stopped
    # shipping the separate file entirely (openSUSE Tumbleweed). Older PyQt6
    # wheels link their bundled libQt6DBus against it; when that load fails,
    # the dynamic linker falls back to the SYSTEM libQt6DBus, whose private-
    # API version almost always mismatches the wheel's core ("version
    # `Qt_6.x.y_PRIVATE_API' not found"). A name-only symlink to any available
    # libglib-2.0.so.0 satisfies the loader (every symbol has lived in
    # libglib-2.0 since glib 2.32), keeping resolution inside the wheel set.
    libgthread_found = False
    for d in search:
        if (Path(d) / "libgthread-2.0.so.0").exists():
            libgthread_found = True
            break
    if not libgthread_found:
        glib_path = None
        for d in list(search) + list(_SYSTEM_LIB_DIRS):
            candidate = Path(d) / "libglib-2.0.so.0"
            if candidate.exists():
                glib_path = candidate
                break
        if glib_path:
            # Always writable: the active runtime (rt) may be the READ-ONLY
            # copy bundled inside the AppImage; markers/compat state must not
            # be written there.
            symlink_dir = state_dir() / "compat"
            symlink_dir.mkdir(exist_ok=True)
            symlink = symlink_dir / "libgthread-2.0.so.0"
            if not symlink.exists():
                symlink.symlink_to(glib_path)
            print(f"[qt-runtime] Created {symlink} -> {glib_path}", flush=True)
            compat_str = str(symlink_dir)
            if compat_str not in parts:
                parts.insert(0, compat_str)
                os.environ["LD_LIBRARY_PATH"] = f"{compat_str}:{os.environ['LD_LIBRARY_PATH']}"
        else:
            print("[qt-runtime] WARNING: neither libgthread-2.0.so.0 nor libglib-2.0.so.0 found", flush=True)


def apply_runtime() -> bool:
    """Prepend the on-demand Qt runtime to sys.path when it is installed.

    Also updates LD_LIBRARY_PATH so the dynamic linker can find Qt6 .so files
    and system glibc compat libs (libpthread.so.0 etc.) at dlopen time.

    Returns True when an external runtime will satisfy PyQt6 imports, False
    when the app should fall back to its normal (dev) environment. Must be
    called before any PyQt6 import. No-op outside frozen builds.
    """
    if not getattr(sys, "frozen", False):
        return False

    rt = runtime_dir()
    marker = rt / ".version"
    if not marker.is_file() or not (rt / "PyQt6").is_dir():
        return False

    try:
        sys.path.insert(0, str(rt))
        _ensure_library_path(rt)
    except Exception as e:  # pragma: no cover - path edge cases only
        logger.warning("[qt-runtime] failed to activate runtime: %s", e)
        return False
    logger.info("[qt-runtime] using external Qt runtime v%s", runtime_version())
    return True


def _set_webengine_flags() -> None:
    """Replicate the GPU/WebEngine env flags the real app sets (app/main.py).

    Kept in one place so the probe exercises the exact same environment the
    app will run with. Must happen before QApplication is constructed.
    """
    try:
        from app.gl_mode import apply_gl_mode, resolve_gl_mode  # light; no PyQt6
        apply_gl_mode(resolve_gl_mode())
    except Exception:
        pass


def _html_dir() -> Path:
    """Resolve the built frontend dir (same logic as app/main.py)."""
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass and (Path(meipass) / "dist" / "index.html").exists():
        return Path(meipass) / "dist"
    proj = Path(__file__).resolve().parent.parent
    d = proj / "dist"
    if d.exists() and (d / "index.html").exists():
        return d
    return proj


class _ProbeHandler(SimpleHTTPRequestHandler):
    """Tiny static handler for the deep probe; mirrors app/main.py's mappings."""

    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".ts": "application/javascript",
        ".mjs": "application/javascript",
        ".js": "application/javascript",
    }

    def log_message(self, fmt, *args):
        pass


def probe_qt(timeout_ms: int = 20000, deep: bool = False) -> bool:
    """Minimal Qt/WebEngine init test used by the launcher (`Aria --check-qt`).

    Returns True when a QWebEngineView can load. In `deep` mode it loads the
    real frontend (index.html served over a local HTTP server, longer timeout)
    instead of about:blank — used to validate a freshly-installed runtime or
    after a crash. A fatal Qt / WebEngine failure (e.g. Chromium's EGL abort
    on a mismatched kernel) may kill the process with a signal before this
    returns; the launcher treats any non-zero exit as "Qt is broken".
    """
    apply_runtime()          # must come first: sets LD_LIBRARY_PATH so
    _set_webengine_flags()   # PyQt6 can find libpthread.so.0 etc.

    # Patch QSurfaceFormat before QApplication so Qt's GLX plugin uses
    # DoubleBuffer (Mesa llvmpipe has no SingleBuffer+swapInterval=1 config).
    try:
        from app.gl_mode import apply_glx_format_fix
        apply_glx_format_fix()
    except Exception:
        pass

    try:
        from PyQt6.QtCore import QUrl, QTimer
        from PyQt6.QtWidgets import QApplication
        from PyQt6.QtWebEngineWidgets import QWebEngineView
    except Exception as e:
        msg = str(e)
        logger.error("[qt-probe] PyQt6 unavailable: %s", e)
        # A missing shared object here means the library was found on neither
        # the host NOR the AppImage bundle. The bundle carries a fallback for
        # everything precisely so the user never has to hand-install system
        # packages — so we report a bug instead of telling them to run a package
        # manager (which is what we are trying to avoid for end users).
        if "cannot open shared object file" in msg:
            lib = msg.split(":")[0].strip() if ":" in msg else msg
            print(f"[qt-probe] MISSING LIBRARY: {lib} (not found on host or in bundle)", flush=True)
            print(f"[qt-probe] LD_LIBRARY_PATH={os.environ.get('LD_LIBRARY_PATH', '(unset)')}", flush=True)
            print("[qt-probe] This is an Aria packaging bug — please report it with "
                  "the log at ~/.local/share/Aria/aria-launch.log", flush=True)
        return False

    server = None
    try:
        app = QApplication.instance() or QApplication(sys.argv[:1])
        view = QWebEngineView()
        result = {"ok": False, "webgl": False}

        def _done(ok: bool, webgl: bool = False) -> None:
            result["ok"] = bool(ok)
            result["webgl"] = bool(webgl)
            app.quit()

        def _check_webgl(ok: bool) -> None:
            if not ok:
                _done(False)
                return
            # Ask the page whether a real WebGL context can be created. This
            # is the ground truth the launcher uses to pick hardware vs.
            # software rendering (a page can load fine while WebGL is dead).
            # Three.js r0.185 requires WebGL2. A WebGL1-only context is not
            # enough: it was a false positive that selected hardware mode and
            # could blank/crash the whole WebEngine after WebGL2 was lost.
            script = "!!document.createElement('canvas').getContext('webgl2')"
            try:
                view.page().runJavaScript(script, lambda yes: _done(True, bool(yes)))
            except Exception:
                _done(True, False)

        view.loadFinished.connect(_check_webgl)
        if deep:
            try:
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                    s.bind(("", 0))
                    port = s.getsockname()[1]
                server = ThreadingHTTPServer(
                    ("127.0.0.1", port),
                    lambda *a, **kw: _ProbeHandler(*a, directory=str(_html_dir()), **kw),
                )
                threading.Thread(target=server.serve_forever, daemon=True).start()
                url = QUrl(f"http://127.0.0.1:{port}/index.html")
                timeout_ms = max(timeout_ms, 40000)
                logger.info("[qt-probe] deep probe on %s", url.toString())
            except Exception as e:
                logger.warning("[qt-probe] deep probe server failed, using about:blank: %s", e)
                url = QUrl("about:blank")
        else:
            url = QUrl("about:blank")

        QTimer.singleShot(timeout_ms, lambda: _done(False))
        view.setUrl(url)
        app.exec()
        # Machine-readable result for the AppImage launcher: it decides the
        # hardware/software GL mode from these markers.
        print(f"ARIA_WEBGL={'1' if result['webgl'] else '0'}", flush=True)
        return result["ok"]
    except Exception as e:
        logger.error("[qt-probe] probe failed: %s", e)
        return False
    finally:
        if server is not None:
            try:
                server.shutdown()
            except Exception:
                pass
