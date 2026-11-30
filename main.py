#!/usr/bin/env python3
"""Aria Desktop — Entry point."""

import sys
import logging
import threading
from pathlib import Path

# Add project root to path
project_root = Path(__file__).parent
sys.path.insert(0, str(project_root))

import logging

# On-demand Qt runtime. The frozen build ships no PyQt6; if an external
# runtime is installed it must be on sys.path before any PyQt6 import below.
from app.qt_runtime import apply_runtime, probe_qt
apply_runtime()

# Launcher mode: `Aria --check-qt` (used by packaging/AppRun) verifies that
# the Qt/WebEngine runtime can initialize on this host before the full app
# starts. `--deep` additionally loads the real frontend (post-install /
# post-crash validation). Must run before the heavy app.main import.
if "--check-qt" in sys.argv:
    sys.exit(0 if probe_qt(deep=("--deep" in sys.argv)) else 1)

from app import __version__
from app.paths import STATE_DIR, migrate_legacy
from app.file_associations import open_paths_from_argv
from app.single_instance import acquire_instance
from PyQt6.QtWidgets import QApplication
from PyQt6.QtGui import QIcon
from app.main import LyricsEditorWindow


def main():
    log_handlers: list[logging.Handler] = [logging.StreamHandler()]
    try:
        from logging.handlers import RotatingFileHandler
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        log_handlers.append(RotatingFileHandler(
            STATE_DIR / "aria.log",
            maxBytes=2 * 1024 * 1024,
            backupCount=3,
            encoding="utf-8",
        ))
        error_handler = RotatingFileHandler(
            STATE_DIR / "aria-error.log",
            maxBytes=2 * 1024 * 1024,
            backupCount=3,
            encoding="utf-8",
            delay=True,
        )
        error_handler.setLevel(logging.ERROR)
        log_handlers.append(error_handler)
    except Exception:
        pass
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        handlers=log_handlers,
    )

    def _log_uncaught(exc_type, exc, tb):
        logging.getLogger("aria").critical(
            "Unhandled exception", exc_info=(exc_type, exc, tb)
        )
        sys.__excepthook__(exc_type, exc, tb)

    sys.excepthook = _log_uncaught

    _original_thread_excepthook = threading.excepthook

    def _log_uncaught_thread(args):
        logging.getLogger("aria").critical(
            "Unhandled thread exception",
            exc_info=(args.exc_type, args.exc_value, args.exc_traceback),
        )
        _original_thread_excepthook(args)

    threading.excepthook = _log_uncaught_thread

    # File paths/URLs passed by a file manager or the command line. Read them
    # before QApplication gets a chance to rewrite sys.argv.
    open_paths = open_paths_from_argv(sys.argv)

    # One-time migration from the old ~/.config/Aria layout to XDG dirs
    # (config/.cache/data/state). Idempotent; no-op after the first run.
    migrated = migrate_legacy()
    if migrated:
        logging.getLogger(__name__).info(
            "Migrated legacy paths to XDG layout: %s", ", ".join(migrated)
        )

    # Install/refresh the per-user menu entry when running from an AppImage.
    # Runs in a background thread so it never delays window startup.
    def _install_menu_entry():
        try:
            from app.desktop_integration import ensure_menu_entry
            if ensure_menu_entry():
                logging.getLogger(__name__).info("Installed Aria menu entry")
        except Exception:
            pass

    threading.Thread(target=_install_menu_entry, daemon=True).start()

    # GLX/llvmpipe fallback on Wayland: Mesa llvmpipe's GLX does not expose
    # configs matching Qt's default SingleBuffer + swapInterval=1 format.
    # Setting DoubleBuffer before QApplication creation fixes FBConfig matching.
    if sys.platform == "linux":
        try:
            from app.gl_mode import apply_glx_format_fix
            apply_glx_format_fix()
        except Exception:
            pass

    app = QApplication(sys.argv)
    app.setApplicationName("Aria")
    app.setApplicationVersion(__version__)
    try:
        app.setDesktopFileName("aria")
    except Exception:
        pass

    # One primary process owns the window, database, mpv, and MPRIS service.
    # Later launches forward their files to it and exit.
    instance_server = acquire_instance(open_paths)
    if instance_server is None:
        return

    # Set icon if available (SVG preferred, PNG fallback)
    icon_path = project_root / "icons" / "Thumbnail.svg"
    if not icon_path.exists():
        icon_path = project_root / "Thumbnail.png"
    if icon_path.exists():
        app.setWindowIcon(QIcon(str(icon_path)))

    window = LyricsEditorWindow()
    window._instance_server = instance_server
    instance_server.open_requested.connect(window.handle_open_files)
    instance_server.activate_requested.connect(window.activate_instance)
    app.aboutToQuit.connect(instance_server.stop)
    if open_paths:
        window.queue_open_files(open_paths)
    window.show()

    sys.exit(app.exec())


if __name__ == "__main__":
    main()
