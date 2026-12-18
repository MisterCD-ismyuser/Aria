"""PyQt6 main window — wraps the HTML editor with native Auto-Time backend."""

import json
import os
import sys
import socket
import faulthandler
import logging
import threading
from pathlib import Path
from http.server import HTTPServer, ThreadingHTTPServer, SimpleHTTPRequestHandler

# Disable Qt WebEngine's (Chromium) auto-registered MPRIS media session.
# Without this, Chromium's WebEngine process registers itself as
# org.mpris.MediaPlayer2.chromium.* with Identity="Aria" (because the
# WebEngine is launched with --application-name=Aria), and desktop media
# widgets bind to that fake service instead of our real Aria MprisService.
# This must be set BEFORE QApplication is created so Qt picks it up.
os.environ.setdefault(
    "QTWEBENGINE_CHROMIUM_FLAGS",
    "--disable-features=MediaSession,MediaSessionService "
    "--autoplay-policy=no-user-gesture-required",
)

# Rendering mode selection. Chromium blocklists software GL/Vulkan renderers,
# so WebGL context creation fails on GPU-less machines (VMs, llvmpipe, QXL).
# Instead of disabling GPU work (which kills WebGL), Aria picks a mode:
#   - hardware: no extra flags (the system's own GL stack, unchanged).
#   - software: Qt Quick's software backend + Chromium using the host GL
#     (Mesa llvmpipe on GPU-less hosts) with software renderers not blocklisted.
# The AppImage launcher deep-probes this host and sets $ARIA_GL_MODE to the
# verified mode; when unset we fall back to a static guess.
if sys.platform == "linux":
    try:
        from app.gl_mode import (
            apply_gl_mode,
            resolve_gl_mode,
            apply_glx_format_fix,
        )

        apply_gl_mode(resolve_gl_mode())
        # Patch QSurfaceFormat before QApplication so Qt's GLX plugin uses
        # DoubleBuffer (Mesa llvmpipe has no SingleBuffer+swapInterval=1
        # config). Must run before any PyQt6.QtWidgets import.
        apply_glx_format_fix()
    except Exception:
        pass

from PyQt6.QtCore import Qt, QUrl, pyqtSlot, QTimer, QObject, QEvent
from PyQt6.QtGui import QIcon, QAction, QCursor, QPixmap, QPainter, QColor
from PyQt6.QtWidgets import (
    QApplication, QMainWindow, QWidget, QMenu, QSystemTrayIcon,
)
from PyQt6.QtWebEngineWidgets import QWebEngineView
from PyQt6.QtWebEngineCore import QWebEnginePage, QWebEngineProfile
from PyQt6.QtWebChannel import QWebChannel

# Dump the crashing thread's Python traceback on SIGSEGV/SIGABRT (instead of
# only a native core dump) so use-after-free crashes like the volume-slider one
# can be pinned to the exact Python frame. Write to a persistent file as well
# as stderr: a crash that closes the terminal still leaves evidence.
try:
    _crash_dir = Path(
        os.environ.get("XDG_DATA_HOME", str(Path.home() / ".local" / "share"))
    ) / "Aria"
    _crash_dir.mkdir(parents=True, exist_ok=True)
    _CRASH_LOG_FP = open(_crash_dir / "crash.log", "a", buffering=1)
    faulthandler.enable(file=_CRASH_LOG_FP, all_threads=True)
except Exception:
    faulthandler.enable()

# MIOpen: show warnings and errors only (no per-kernel-search info spam)
os.environ.setdefault("MIOPEN_LOG_LEVEL", "2")

from app.web_bridge import WebBridge
from app.audio_service import AudioService
from app import playback_positions as positions_db
from app import audiobook_progress
from app._binaries import resolve_bin, clean_env, open_with_default_app
from app.paths import CACHE_DIR, DATA_DIR

FFMPEG = resolve_bin("ffmpeg", "FFMPEG_BIN")

logger = logging.getLogger(__name__)

# Global reference for WebBridge.get_audio_path()
_app_window = None

# Resolve paths relative to this file
_APP_DIR = Path(__file__).parent
_PROJECT_DIR = _APP_DIR.parent

# In frozen (PyInstaller) builds the frontend is bundled at sys._MEIPASS/dist.
_MEIPASS = getattr(sys, "_MEIPASS", None)
if _MEIPASS and (Path(_MEIPASS) / "dist" / "index.html").exists():
    _HTML_DIR = Path(_MEIPASS) / "dist"
else:
    # Prefer the Vite build output (dist/) so the browser gets real JS modules.
    # Falls back to the source tree if dist/ hasn't been built yet.
    _HTML_DIR = _PROJECT_DIR / "dist"
if not _HTML_DIR.exists() or not (_HTML_DIR / "index.html").exists():
    _HTML_DIR = _PROJECT_DIR


def _find_free_port():
    """Find a random available port."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("", 0))
        return s.getsockname()[1]


def _build_web_profile(parent):
    """Persistent WebEngine profile with an explicit disk HTTP cache.

    The default profile gave us no stable cache directory, so every launch
    started cold and re-fetched all card artwork from /local. Keeping the
    cache under our XDG cache dir makes cover loads fast across launches.
    """
    cache_dir = CACHE_DIR / "webengine"
    storage_dir = DATA_DIR / "webengine"
    cache_dir.mkdir(parents=True, exist_ok=True)
    storage_dir.mkdir(parents=True, exist_ok=True)
    profile = QWebEngineProfile("Aria", parent)
    profile.setCachePath(str(cache_dir))
    profile.setPersistentStoragePath(str(storage_dir))
    profile.setHttpCacheType(QWebEngineProfile.HttpCacheType.DiskHttpCache)
    profile.setHttpCacheMaximumSize(512 * 1024 * 1024)
    return profile


class _EditorHandler(SimpleHTTPRequestHandler):
    """HTTP handler that serves Fork/V11/ for / and filesystem for /local/*."""

    # .ts files are misregistered by Python's mimetypes module as
    # "text/vnd.trolltech.linguist" (a QML MIME type). For our use they're
    # compiled by Vite into the dist/ folder, but if someone ever serves
    # them raw we still want the browser to treat them as JS.
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".ts": "application/javascript",
        ".mjs": "application/javascript",
        ".js": "application/javascript",
    }

    def __init__(self, *args, html_dir=None, **kwargs):
        self._html_dir = html_dir
        super().__init__(*args, directory=str(html_dir), **kwargs)

    def do_GET(self):
        # Route /local/<path> to filesystem root
        if self.path.startswith("/local/"):
            from urllib.parse import unquote, urlparse
            parsed = urlparse(self.path)
            fs_path = "/" + unquote(parsed.path[len("/local/"):])
            self._serve_file(fs_path, parsed.query)
            return
        # Route /lib/<path> to the project root (static model files, fonts, etc.)
        if self.path.startswith("/lib/"):
            from urllib.parse import unquote, urlparse
            parsed = urlparse(self.path)
            fs_path = str(_PROJECT_DIR / unquote(parsed.path.lstrip("/")))
            self._serve_file(fs_path, parsed.query)
            return
        # Route /local-wav/<path> — transcodes any file to WAV via ffmpeg (fallback for files the browser can't decode)
        if self.path.startswith("/local-wav/"):
            self._local_wav()
            return
        # Route /radio-proxy?url=<stream_url> — proxies remote radio streams for visualizer CORS
        if self.path.startswith("/radio-proxy"):
            self._proxy_radio_stream()
            return
        # Route /cd-stream?start=<bytes>[&critical=1] — shared single-reader CDDA
        # ring buffer used by both mpv and the WebAudio visualizer feed.
        if self.path.startswith("/cd-stream"):
            self._cd_stream()
            return
        # Default: serve from HTML dir
        super().do_GET()

    def _serve_file(self, fs_path, query=""):
        """Serve a single file from the filesystem. Supports Range requests for audio seeking."""
        import os
        import mimetypes
        from email.utils import formatdate
        from urllib.parse import parse_qs
        fs_path = os.path.normpath(fs_path)
        if not os.path.isfile(fs_path):
            self.send_error(404, "File not found")
            return
        mime, _ = mimetypes.guess_type(fs_path)
        if mime is None:
            mime = "application/octet-stream"
        if "linguist" in mime:
            mime = "application/javascript"
        file_size = os.path.getsize(fs_path)
        file_mtime = os.path.getmtime(fs_path)
        etag = '"' + str(int(file_mtime)) + '-' + str(file_size) + '"'
        is_image = mime.startswith("image/")
        versioned = bool(parse_qs(query or "").get("v"))
        if is_image:
            cache_control = ("public, max-age=31536000, immutable"
                             if versioned else "no-cache")
        else:
            cache_control = "public, max-age=604800"

        if_match = self.headers.get('If-None-Match')
        if if_match and if_match == etag:
            self.send_response(304)
            self.end_headers()
            return

        # Range request support (required for HTML5 audio element seeking)
        range_header = self.headers.get('Range')
        if range_header and range_header.startswith('bytes='):
            range_spec = range_header[6:]
            start_str, end_str = range_spec.split('-', 1)
            start = int(start_str) if start_str else 0
            end = int(end_str) if end_str else file_size - 1
            end = min(end, file_size - 1)
            content_length = end - start + 1

            self.send_response(206)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(content_length))
            self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", cache_control)
            self.send_header("Last-Modified", formatdate(file_mtime, usegmt=True))
            self.end_headers()
            with open(fs_path, "rb") as f:
                f.seek(start)
                remaining = content_length
                try:
                    while remaining > 0:
                        chunk_size = min(65536, remaining)
                        chunk = f.read(chunk_size)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        remaining -= len(chunk)
                except (ConnectionResetError, BrokenPipeError):
                    pass
            return

        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(file_size))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("ETag", etag)
        self.send_header("Cache-Control", cache_control)
        self.send_header("Last-Modified", formatdate(file_mtime, usegmt=True))
        self.end_headers()
        with open(fs_path, "rb") as f:
            try:
                while chunk := f.read(65536):
                    self.wfile.write(chunk)
            except (ConnectionResetError, BrokenPipeError):
                pass

    def log_message(self, fmt, *args):
        pass  # Silence request logs

    def _local_wav(self):
        """Transcode a local file to WAV via ffmpeg (fallback for browser-decoder failures)."""
        from urllib.parse import unquote, urlparse
        import subprocess

        parsed = urlparse(self.path)
        fs_path = "/" + unquote(parsed.path[len("/local-wav/"):])
        fs_path = os.path.normpath(fs_path)

        if not os.path.isfile(fs_path):
            self.send_error(404, "File not found")
            return

        print(f"[aria-player] local-wav: transcoding {fs_path}")

        try:
            proc = subprocess.Popen(
                [
                    FFMPEG, '-hide_banner', '-loglevel', 'error',
                    '-i', fs_path,
                    '-f', 'wav', '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '2',
                    'pipe:1'
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=clean_env(),
            )
        except Exception as e:
            print(f"[aria-player] local-wav: ffmpeg failed: {e}")
            self.send_error(502, f"Failed to start transcoder: {e}")
            return

        print(f"[aria-player] local-wav: streaming WAV")

        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-cache, no-store")
        self.end_headers()

        try:
            while True:
                chunk = proc.stdout.read(65536)
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                    self.wfile.flush()
                except (ConnectionResetError, BrokenPipeError):
                    break
        finally:
            proc.kill()
            proc.wait()

    def _cd_stream(self):
        """Serve the shared CDDA ring buffer as an open-ended WAV stream."""
        from urllib.parse import urlparse, parse_qs
        from app.cd.stream import get_stream, wav_header

        parsed = urlparse(self.path)
        params = parse_qs(parsed.query)
        try:
            start = max(0, int(params.get("start", ["0"])[0] or 0))
        except (TypeError, ValueError):
            start = 0
        critical = (params.get("critical", ["0"])[0] or "0") in ("1", "true", "yes")
        stream = get_stream()
        reader = stream.open_reader(start, critical=critical)
        if not reader:
            self.send_error(404, "No active CD stream")
            return

        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-cache, no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(wav_header())
            self.wfile.flush()
            while True:
                chunk = reader.read(65536, timeout=1.0)
                if chunk is None:
                    continue
                if not chunk:
                    break
                self.wfile.write(chunk)
                self.wfile.flush()
        except (ConnectionResetError, BrokenPipeError, OSError):
            pass
        finally:
            reader.close()

    def _proxy_radio_stream(self):
        """Proxy a remote radio stream through localhost, transcoding to WAV for the visualizer."""
        from urllib.parse import urlparse, parse_qs
        import subprocess

        parsed = urlparse(self.path)
        params = parse_qs(parsed.query)
        stream_url = params.get('url', [None])[0]
        if not stream_url:
            self.send_error(400, "Missing url parameter")
            return

        print(f"[aria-player] radio-proxy: transcoding {stream_url}")

        try:
            proc = subprocess.Popen(
                [
                    FFMPEG, '-hide_banner', '-loglevel', 'error',
                    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
                    '-i', stream_url,
                    '-f', 'wav', '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '2',
                    'pipe:1'
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=clean_env(),
            )
        except Exception as e:
            print(f"[aria-player] radio-proxy: ffmpeg failed: {e}")
            self.send_error(502, f"Failed to start transcoder: {e}")
            return

        print(f"[aria-player] radio-proxy: streaming WAV")

        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-cache, no-store")
        self.end_headers()

        try:
            while True:
                chunk = proc.stdout.read(4096)
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                    self.wfile.flush()
                except (ConnectionResetError, BrokenPipeError):
                    break
        finally:
            proc.kill()
            proc.wait()


class _LyricsEditorPage(QWebEnginePage):
    """Custom QWebEnginePage that intercepts file chooser to capture audio paths."""

    def __init__(self, main_window, profile=None, parent=None):
        if profile is not None:
            super().__init__(profile, parent)
        else:
            super().__init__(parent)
        self._main_window = main_window

    def chooseFiles(self, mode, old_files, accepted_mime_types):
        files = super().chooseFiles(mode, old_files, accepted_mime_types)
        if files:
            path = files[0]
            ext = path.lower()
            if (
                "audio" in " ".join(accepted_mime_types).lower()
                or ext.endswith((".mp3", ".wav", ".ogg", ".m4a", ".flac", ".wma", ".aac", ".opus"))
            ):
                self._main_window.set_audio_path(path)
                logger.info("Audio path captured via chooseFiles: %s", path)
        else:
            logger.info("chooseFiles: no files selected")
        return files

    def createWindow(self, window_type):
        """Open external links (target='_blank') in the system browser."""
        page = _LyricsEditorPage(self._main_window, self.profile(), self)
        page.urlChanged.connect(lambda url: self._open_in_browser(url))
        return page

    def _open_in_browser(self, url):
        """Open a URL in the system default browser."""
        if url.isValid() and (url.scheme() == 'http' or url.scheme() == 'https'):
            open_with_default_app(url.toString())


class _AriaWebView(QWebEngineView):
    """Web view that captures native dropped file paths for the web UI.

    Qt WebEngine exposes dropped File objects without their filesystem paths,
    so the HTML5 drop event alone cannot tell the Metadata Editor which file
    was dropped. Capture QUrls from the native event and hand them to JS.
    """

    def __init__(self, main_window):
        super().__init__()
        self._main_window = main_window

    def dropEvent(self, event):
        try:
            paths = []
            mime = event.mimeData()
            if mime is not None and mime.hasUrls():
                for url in mime.urls():
                    if url.isLocalFile():
                        path = url.toLocalFile()
                        if path:
                            paths.append(path)
            if paths:
                self._main_window.bridge.queue_native_drops(paths)
                js = (
                    "window.__ariaNativeDrop && window.__ariaNativeDrop("
                    + json.dumps(paths)
                    + ");"
                )
                QTimer.singleShot(
                    0,
                    lambda: self.page().runJavaScript(js),
                )
        except Exception as e:
            logger.debug("[drop] native capture failed: %s", e)
        super().dropEvent(event)


class _WebDropFilter(QObject):
    """Observe native drops delivered to WebEngine's internal render widget.

    QWebEngineView itself often does not receive dropEvent — the renderer's
    child widget does. An application event filter catches those events no
    matter which child gets them, stores the local paths, then nudges JS.
    """

    def __init__(self, window):
        super().__init__(window)
        self._window = window

    def eventFilter(self, obj, event):
        try:
            etype = event.type()
            if etype not in (QEvent.Type.DragEnter, QEvent.Type.DragMove, QEvent.Type.Drop):
                return False
            if not isinstance(obj, QWidget):
                return False
            view = self._window.web_view
            focus = view.focusProxy() if hasattr(view, "focusProxy") else None
            if not (obj is view or obj is focus or view.isAncestorOf(obj)):
                return False
            mime = event.mimeData() if hasattr(event, "mimeData") else None
            if mime is None or not mime.hasUrls():
                return False
            if etype in (QEvent.Type.DragEnter, QEvent.Type.DragMove):
                try:
                    event.acceptProposedAction()
                except Exception:
                    pass
            urls = list(mime.urls())
            if etype == QEvent.Type.Drop:
                paths = [u.toLocalFile() for u in urls if u.isLocalFile()]
                if paths:
                    self._window.bridge.queue_native_drops(paths)
                    js = (
                        "window.__ariaNativeDrop && window.__ariaNativeDrop("
                        + json.dumps(paths)
                        + ");"
                    )
                    QTimer.singleShot(
                        0,
                        lambda: view.page().runJavaScript(js),
                    )
        except Exception as e:
            logger.debug("[drop] event filter failed: %s", e)
        return False


class LyricsEditorWindow(QMainWindow):
    """Main application window hosting the HTML lyrics editor."""
    def __init__(self):
        super().__init__()
        self.setWindowTitle("Aria")
        self.setMinimumSize(1200, 700)
        self.resize(1400, 900)

        # ── Start local HTTP server ──
        self._port = _find_free_port()
        self._server = ThreadingHTTPServer(
            ("127.0.0.1", self._port),
            lambda *args: _EditorHandler(*args, html_dir=_HTML_DIR),
        )
        self._server_thread = threading.Thread(
            target=self._server.serve_forever, daemon=True
        )
        self._server_thread.start()
        logger.info("HTTP server on port %d serving %s", self._port, _HTML_DIR)

        self.bridge = WebBridge(self)
        self.bridge.set_http_port(self._port)
        self.bridge.player_event.connect(self._on_player_event)
        self._close_to_tray = bool(self.bridge._config_cache.get("close_to_tray", False))
        self._tray_icon = None
        self._force_quit = False
        self._tray_menu = None

        # ── Web Engine ──
        self.web_profile = _build_web_profile(self)
        self.web_view = _AriaWebView(self)
        self._drop_filter = _WebDropFilter(self)
        QApplication.instance().installEventFilter(self._drop_filter)
        self.setCentralWidget(self.web_view)

        # ── Custom page (intercepts file chooser for audio paths) ──
        self.custom_page = _LyricsEditorPage(self, self.web_profile, self)
        self.web_view.setPage(self.custom_page)

        # ── QWebChannel ──
        self.channel = QWebChannel()
        self.channel.registerObject("bridge", self.bridge)

        # ── Initialize library database ──
        from app.library import init_db, purge_missing_files
        init_db()
        positions_db.init_table()
        audiobook_progress.init_table()

        # ── Initialize audiobook tables (created by init_db) ──
        # The audiobook scanner is lazy-loaded when needed.

        # ── Back up all app data on startup if stale ──
        try:
            from app.app_backup import check_and_backup_if_stale
            threading.Thread(
                target=check_and_backup_if_stale,
                daemon=True,
                name="app-backup",
            ).start()
        except Exception as e:
            logger.warning("[Backup] startup backup check failed: %s", e)

        # ── One-time missing-file sweep at startup ──
        # Independent of Intelligent Scan: removes DB rows whose files are
        # gone so Intelligent Scan never has to skip past them.
        try:
            stats = purge_missing_files()
            if stats.get("purged", 0) > 0:
                logger.info("[Library] startup purge removed %d stale rows",
                            stats["purged"])
        except Exception as e:
            logger.warning("[Library] startup purge failed: %s", e)

        # ── Periodic missing-file sweep (every 10 min) ──
        self._purge_timer = QTimer(self)
        self._purge_timer.setInterval(10 * 60 * 1000)  # 10 minutes
        self._purge_timer.timeout.connect(self._periodic_purge)
        self._purge_timer.start()

        # ── Periodic full app-data backup (daily) ──
        from app.app_backup import check_and_backup_if_stale
        self._backup_timer = QTimer(self)
        self._backup_timer.setInterval(24 * 60 * 60 * 1000)  # 1 day
        self._backup_timer.timeout.connect(lambda: threading.Thread(
            target=check_and_backup_if_stale, daemon=True, name="app-backup",
        ).start())
        self._backup_timer.start()

        # ── Initialize audio service and attach to bridge ──
        self.audio_service = AudioService()
        self.audio_service.start()
        self.bridge.attach_audio_service(self.audio_service)

        # ── MPRIS D-Bus integration (Linux desktop media controls) ──
        # A single MprisService is created at `org.mpris.MediaPlayer2.aria`
        # (no instance suffix). It follows the currently active Aria service
        # (music by default; switches to audiobook/radio when those become
        # active via _on_active_mode_changed). A single well-known name means
        # desktop widgets have exactly one "Aria" player to bind to — no
        # ambiguity, no per-kind instances cluttering the picker.
        #
        # The Qt WebEngine's Chromium process auto-registers its own
        # org.mpris.MediaPlayer2.chromium.* fake player unless disabled; we
        # disable it via QTWEBENGINE_CHROMIUM_FLAGS at the top of this file.
        self.mpris = None
        try:
            from app.mpris_service import MprisService
            self.mpris = MprisService(
                kind="primary",
                on_next_prev=self.bridge._on_player_command,
                on_shuffle_changed=self.bridge._on_shuffle_command,
            )
            # Default to music; _on_active_mode_changed switches this to
            # the audiobook or radio service when the user starts one.
            self.mpris.set_service(self.audio_service)

            # Wire active mode → MprisService.set_service()
            self.bridge.active_mode_changed.connect(self._on_active_mode_changed)
            # Reflect in-app shuffle clicks back to the MPRIS service so the
            # desktop widget flashes its shuffle button as confirmation.
            self.bridge.shuffle_changed.connect(self._on_bridge_shuffle_changed)
        except Exception as e:
            logger.warning("MPRIS: failed to start — %s", e)
            import traceback
            traceback.print_exc()
            self.mpris = None

        # ── Initialize metadata enhancement worker ──
        from app.metadata import EnhancementWorker
        album_art_alongside = os.environ.get("ARIA_ALBUM_ART_ALONGSIDE", "").lower() in ("true", "1", "yes")
        album_art_custom_path = self.bridge._config_cache.get("album_art_custom_path", "")
        self.enhancement_worker = EnhancementWorker(album_art_alongside, album_art_custom_path)
        # Worker re-reads settings from the bridge cache each cycle so
        # dropdown changes in the UI take effect without needing to
        # restart the worker.
        self.enhancement_worker._get_config = lambda: {
            "alongside": self.bridge._config_cache.get("album_art_alongside", False),
            "custom": self.bridge._config_cache.get("album_art_custom_path", ""),
        }
        self.bridge.attach_enhancement_worker(self.enhancement_worker)
        self.enhancement_worker.start()

        # ── Auto-start genre enrichment if pending songs exist ──
        from app.metadata import get_pending_by_purpose
        pending_genre = get_pending_by_purpose("genre")
        if pending_genre:
            import uuid as _uuid
            from app.web_bridge import _GenreEnrichmentWorker
            job_id = _uuid.uuid4().hex
            self.genre_worker = _GenreEnrichmentWorker(job_id, scope="all")
            self.genre_worker.progress.connect(self.bridge._on_scan_progress)
            self.genre_worker.finished_with_stats.connect(self.bridge._on_scan_finished)
            self.bridge._scan_workers[job_id] = self.genre_worker
            self.genre_worker.start()
            print(f"[Main] Auto-started genre enrichment: {len(pending_genre)} pending songs")

        self.custom_page.setWebChannel(self.channel)

        # Connect bridge signals to status bar
        self.bridge.progress.connect(self._on_bridge_progress)
        self.bridge.error.connect(self._on_bridge_error)
        self.bridge.result_ready.connect(self._on_bridge_result)
        self.bridge.debug_log.connect(self._on_bridge_debug)

        # ── Status Bar ──
        # The native Qt status bar is hidden permanently — the UI shows its
        # own status/progress indicators, so the bar only added clutter.
        self.statusBar().hide()

        # ── Load HTML Editor via HTTP ──
        url = f"http://127.0.0.1:{self._port}/index.html"
        self.web_view.setUrl(QUrl(url))
        logger.info("Loaded HTML editor from %s", url)

        # Signal JS when the browser is fully initialized (GPU + renderer ready)
        self.web_view.loadFinished.connect(self._on_first_load)
        self._load_finished_fired = False

        if self._close_to_tray:
            self._ensure_tray_icon()

    def queue_open_files(self, paths: list[str]) -> None:
        """Queue files opened before the frontend finished loading."""
        try:
            self.bridge.queue_open_files(paths)
        except Exception as e:
            logger.warning("open files: queue failed: %s", e)

    def handle_open_files(self, paths: list[str]) -> None:
        """Handle files forwarded by a later Aria launch."""
        self.queue_open_files(paths)
        self.activate_instance()

    def _on_player_event(self, event_name: str, payload) -> None:
        if event_name == "wake_fired":
            self.activate_instance()

    def activate_instance(self) -> None:
        """Bring the primary window forward without disturbing its state."""
        try:
            if self.isMinimized():
                self.showNormal()
            elif not self.isVisible():
                self.show()
            self.raise_()
            self.activateWindow()
        except Exception:
            pass

    def _tray_icon_image(self) -> QIcon:
        icon = QApplication.instance().windowIcon()
        if not icon.isNull():
            return icon
        for name in ("aria", "audio-x-generic", "applications-multimedia"):
            icon = QIcon.fromTheme(name)
            if not icon.isNull():
                return icon
        pixmap = QPixmap(64, 64)
        pixmap.fill(Qt.GlobalColor.transparent)
        painter = QPainter(pixmap)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(QColor("#66b3ff"))
        painter.drawEllipse(6, 6, 52, 52)
        painter.end()
        return QIcon(pixmap)

    def _ensure_tray_icon(self) -> None:
        if self._tray_icon is not None:
            self._tray_icon.show()
            return
        if not QSystemTrayIcon.isSystemTrayAvailable():
            logger.info("System tray is not available on this desktop")
            return
        self._tray_icon = QSystemTrayIcon(self._tray_icon_image(), self)
        self._tray_icon.setToolTip("Aria")
        self._tray_menu = QMenu()
        self._tray_show_action = QAction("Show Aria", self._tray_menu)
        self._tray_show_action.triggered.connect(self.activate_instance)
        self._tray_quit_action = QAction("Quit Aria", self._tray_menu)
        self._tray_quit_action.triggered.connect(self._quit_from_tray)
        self._tray_menu.addAction(self._tray_show_action)
        self._tray_menu.addSeparator()
        self._tray_menu.addAction(self._tray_quit_action)
        self._tray_icon.setContextMenu(self._tray_menu)
        self._tray_icon.activated.connect(self._on_tray_activated)
        self._tray_icon.show()

    def _on_tray_activated(self, reason) -> None:
        if reason == QSystemTrayIcon.ActivationReason.Context:
            QTimer.singleShot(100, self._show_tray_menu_if_needed)
            return
        if reason in (
            QSystemTrayIcon.ActivationReason.Trigger,
            QSystemTrayIcon.ActivationReason.DoubleClick,
            QSystemTrayIcon.ActivationReason.MiddleClick,
        ):
            self.activate_instance()

    def _show_tray_menu_if_needed(self) -> None:
        if self._tray_menu is not None and not self._tray_menu.isVisible():
            self._tray_menu.popup(QCursor.pos())

    def _quit_from_tray(self) -> None:
        self._force_quit = True
        self.activate_instance()
        QTimer.singleShot(0, self.close)

    def set_close_to_tray(self, enabled: bool) -> None:
        self._close_to_tray = bool(enabled)
        if self._close_to_tray:
            self._ensure_tray_icon()
            return
        if self._tray_icon is not None:
            self._tray_icon.hide()
        if not self.isVisible() or self.isMinimized():
            self.activate_instance()

    def _on_first_load(self, ok):
        if self._load_finished_fired: return
        self._load_finished_fired = True
        self.bridge._page_loaded = True

        # The real frontend rendered: prove this Qt runtime on this host so
        # the launcher can trust it on the next launch (and can tell when a
        # fresh install actually took). Writes qt-runtime/.known_good.
        if ok:
            try:
                from app.qt_runtime import state_dir, runtime_version
                v = runtime_version()
                if v:
                    # Markers always live in the writable user dir — the active
                    # runtime may be the read-only one bundled in the AppImage.
                    sd = state_dir()
                    sd.mkdir(parents=True, exist_ok=True)
                    (sd / ".known_good").write_text(v)
            except Exception:
                pass

        # Store current audio path for Auto-Time processing
        self._current_audio_path = None

        # Register global for WebBridge.get_audio_path()
        global _app_window
        _app_window = self

        # Set once the user confirms closing with active alarms armed.
        self._close_confirmed = False

        # Restore saved zoom factor
        zoom = self.bridge._config_cache.get("zoom_factor", 1.0)
        self.web_view.setZoomFactor(zoom)

        # Persist + show zoom changes automatically (Ctrl+Scroll, Ctrl+Plus/Minus,
        # pinch). Connected after the restore so startup doesn't flash a toast.
        # The C++ QWebEnginePage::zoomFactorChanged signal is not exposed by
        # every PyQt6 binding (missing in 6.10), so guard it and fall back to
        # polling the view's zoom factor when the signal is unavailable.
        _zoom_signal = getattr(self.custom_page, "zoomFactorChanged", None)
        if _zoom_signal is not None:
            _zoom_signal.connect(self._on_zoom_changed)
        else:
            self._last_zoom_factor = zoom
            self._zoom_poll_timer = QTimer(self)
            self._zoom_poll_timer.setInterval(500)
            self._zoom_poll_timer.timeout.connect(self._poll_zoom)
            self._zoom_poll_timer.start()

        # Safety net: if the app receives a quit signal from the OS (e.g.
        # SIGINT / macOS Quit menu), shut down mpv cleanly even if
        # closeEvent never fires.
        QApplication.instance().aboutToQuit.connect(self._cleanup)

    def _cleanup(self):
        """Shut down services. Called by closeEvent and aboutToQuit."""
        if self._tray_icon is not None:
            try:
                self._tray_icon.hide()
            except Exception:
                pass
        if hasattr(self, "_purge_timer") and self._purge_timer:
            try:
                self._purge_timer.stop()
            except Exception:
                pass
        if hasattr(self, "_backup_timer") and self._backup_timer:
            try:
                self._backup_timer.stop()
            except Exception:
                pass
        if hasattr(self, "enhancement_worker") and self.enhancement_worker:
            try:
                self.enhancement_worker.stop()
                self.enhancement_worker.wait(2000)
            except Exception:
                pass
        # Stop MPRIS D-Bus service first (releases bus name + joins recv thread)
        if getattr(self, "mpris", None) is not None:
            try:
                self.mpris.stop()
            except Exception:
                pass
        if hasattr(self, "audio_service") and self.audio_service:
            try:
                self.audio_service.shutdown()
            except Exception:
                pass
        if hasattr(self, "bridge") and self.bridge:
            from PyQt6.QtWidgets import QApplication
            try:
                self.bridge.shutdown_workers()
            except Exception:
                pass
            try:
                QApplication.processEvents()
            except Exception:
                pass
            try:
                self.bridge.flush_config()
            except Exception:
                pass

    def closeEvent(self, event):
        """Shut down the HTTP server and audio service on window close.

        If a wake/sleep alarm is armed, intercept the close and ask the
        frontend to confirm first (the themed warning modal)."""
        if not self._close_confirmed:
            try:
                if self.bridge.editor_has_unsaved_work():
                    self._force_quit = False
                    event.ignore()
                    self.bridge.player_event.emit(
                        "app_close_warning", {"reason": "editor"}
                    )
                    return
            except Exception as e:
                logger.debug("closeEvent guard check failed: %s", e)
        if self._close_to_tray and not self._close_confirmed and not self._force_quit:
            self._ensure_tray_icon()
            if self._tray_icon is not None and self._tray_icon.isVisible():
                self.hide()
                event.ignore()
                return
        if not self._close_confirmed:
            try:
                if self.bridge.has_active_alarms():
                    self._force_quit = False
                    event.ignore()
                    self.bridge.player_event.emit(
                        "app_close_warning", {"reason": "alarm"}
                    )
                    return
            except Exception as e:
                logger.debug("closeEvent guard check failed: %s", e)
        self._close_confirmed = False
        self._force_quit = False
        if self._server:
            self._server.shutdown()
        self._cleanup()
        super().closeEvent(event)

    def confirm_close(self):
        """Called from JS when the user confirms exiting with alarms armed."""
        self._close_confirmed = True
        self.close()

    # ── Helpers ──

    def _run_js(self, script):
        """Execute JavaScript in the web view."""
        self.web_view.page().runJavaScript(script)

    def set_audio_path(self, path):
        """Set the current audio file path (called from JS)."""
        self._current_audio_path = path

    def get_audio_path(self):
        """Get the current audio file path."""
        return self._current_audio_path or ""

    def get_http_port(self):
        """Get the local HTTP server port."""
        return self._port

    def _on_zoom_changed(self, factor):
        """Persist zoom factor to config and show the zoom level indicator."""
        self.bridge._config_cache["zoom_factor"] = factor
        if self.bridge._config_save_timer.isActive():
            self.bridge._config_save_timer.stop()
        self.bridge._config_save_timer.start()
        try:
            self._run_js(f"window.showZoomToast && window.showZoomToast({int(round(factor * 100))})")
        except Exception:
            pass

    def _poll_zoom(self):
        """Fallback for persisting zoom changes when the PyQt6 binding doesn't
        expose QWebEnginePage::zoomFactorChanged. Cheap: only fires when the
        view's zoom factor actually changes."""
        factor = self.web_view.zoomFactor()
        if abs(factor - self._last_zoom_factor) > 0.001:
            self._last_zoom_factor = factor
            self._on_zoom_changed(factor)

    def _periodic_purge(self):
        """Called by QTimer every 10 minutes. Sweeps the library for
        deleted/moved files and removes their DB rows silently."""
        from app.library import purge_missing_files
        try:
            stats = purge_missing_files()
            if stats.get("purged", 0) > 0:
                logger.info("[Library] periodic purge removed %d stale rows",
                            stats["purged"])
        except Exception as e:
            logger.warning("[Library] periodic purge failed: %s", e)

    # ── Bridge signal handlers ──

    def _on_bridge_progress(self, message):
        logger.debug("[Bridge] progress: %s", message)

    def _on_bridge_error(self, message):
        logger.warning("[Bridge] error: %s", message)
        # Re-enable setup buttons so user can retry after an install failure.
        # The error itself is surfaced in-app by the frontend's onError toast —
        # never a native alert(), which Qt WebEngine would show as a Qt window.
        self._run_js(
            "(function(){"
            "var a=document.getElementById('auto-time-setup-install'),"
            "b=document.getElementById('auto-time-setup-cpu');"
            "if(a)a.disabled=false;"
            "if(b)b.disabled=false;"
            "})()"
        )

    def _on_bridge_result(self, json_result):
        """Pass Auto-Time results back to JS."""
        escaped = json_result.replace("\\", "\\\\").replace("'", "\\'")
        self._run_js(f"handleAutoTimeResult('{escaped}')")

    def _on_bridge_debug(self, message):
        """Log JS console debug output to the terminal. The message already
        carries a [JS] prefix (and [aria-player] for app logs)."""
        print(message)
        logger.debug("%s", message)

    def _on_active_mode_changed(self, mode: str) -> None:
        """React to the JS frontend reporting an active mode change.

        The single MprisService (org.mpris.MediaPlayer2.aria) follows the
        currently active Aria service so desktop widgets always see the
        right now-playing info regardless of whether music, an audiobook,
        or radio is active.
        """
        if getattr(self, "mpris", None) is None:
            return
        try:
            if mode == "audiobook":
                self.mpris.set_service(self.bridge._audiobook_service())
            elif mode == "radio":
                self.mpris.set_service(self.bridge._radio_service())
            elif mode == "none" and getattr(self, "audio_service", None) is not None:
                self.mpris.set_service(self.audio_service)
            # mode == "music" is implicit — the audio service is already attached.
        except Exception as e:
            logger.warning("MPRIS: active mode attach failed for %r: %s", mode, e)

    def _on_bridge_shuffle_changed(self, enabled: bool) -> None:
        """Reflect an in-app shuffle click back to the MPRIS service so the
        desktop widget flashes its shuffle button as confirmation."""
        if getattr(self, "mpris", None) is not None:
            try:
                self.mpris.set_shuffle_external(enabled)
            except Exception as e:
                logger.warning("MPRIS: shuffle reflect failed: %s", e)
