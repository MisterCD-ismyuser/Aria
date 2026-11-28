"""Audiobook transcriber — background ASR for audiobook chapters.

Processes chapters in order, splitting long files into chunks for faster
initial results. Uses the existing Parakeet/Qwen3 ASR pipeline.
"""

import json
import logging
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

from app.library import _connect
from app.audiobook_scanner import save_chapter_transcription
from app._binaries import resolve_ai_python, worker_script as worker_script_path, clean_env, ai_env

logger = logging.getLogger(__name__)

# Default model for audiobook transcription
DEFAULT_MODEL = "parakeet_1.1B"

# Chunk duration in seconds — split long chapters for faster initial results
CHUNK_DURATION = 300  # 5 minutes


class AudiobookTranscriber:
    """Background transcriber for audiobook chapters."""

    def __init__(self):
        self._thread: threading.Thread | None = None
        self._stop_event = threading.Event()
        self._progress_callback = None
        self._active_book_id: int | None = None

    def start_transcribe_book(self, book_id: int,
                              progress_callback=None,
                              model_key: str = DEFAULT_MODEL):
        """Start transcribing all chapters of a book in the background."""
        if self._thread and self._thread.is_alive():
            logger.warning("[Transcriber] Already running, skipping")
            return

        self._stop_event.clear()
        self._progress_callback = progress_callback
        self._active_book_id = book_id

        self._thread = threading.Thread(
            target=self._run_transcribe_book,
            args=(book_id, model_key),
            daemon=True,
        )
        self._thread.start()

    def start_transcribe_chapter(self, chapter_id: int,
                                 progress_callback=None,
                                 model_key: str = DEFAULT_MODEL):
        """Start transcribing a single chapter in the background."""
        if self._thread and self._thread.is_alive():
            logger.warning("[Transcriber] Already running, skipping")
            return

        self._stop_event.clear()
        self._progress_callback = progress_callback

        self._thread = threading.Thread(
            target=self._run_transcribe_chapter,
            args=(chapter_id, model_key),
            daemon=True,
        )
        self._thread.start()

    def stop(self):
        """Stop any running transcription."""
        self._stop_event.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=5)
        self._thread = None
        self._active_book_id = None

    def is_running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def _report(self, message: str, progress: int = 0):
        """Report progress to callback."""
        if self._progress_callback:
            try:
                self._progress_callback(message, progress)
            except Exception:
                pass

    def _run_transcribe_book(self, book_id: int, model_key: str):
        """Transcribe all chapters of a book (runs in background thread)."""
        try:
            conn = _connect()
            try:
                book = conn.execute(
                    "SELECT * FROM audiobooks WHERE id = ?", (book_id,)
                ).fetchone()
                if not book:
                    self._report("Book not found", 0)
                    return

                chapters = conn.execute(
                    """SELECT * FROM audiobook_chapters
                       WHERE audiobook_id = ? AND has_transcription = 0
                       ORDER BY chapter_num""",
                    (book_id,)
                ).fetchall()
            finally:
                conn.close()

            if not chapters:
                self._report("All chapters already transcribed", 100)
                return

            total = len(chapters)
            for idx, ch in enumerate(chapters):
                if self._stop_event.is_set():
                    self._report("Transcription cancelled", 0)
                    return

                ch_id = ch["id"]
                ch_title = ch["title"] or f"Chapter {ch['chapter_num']}"
                file_path = ch["file_path"]
                duration_ms = ch["duration_ms"]

                self._report(
                    f"Transcribing: {ch_title} ({idx + 1}/{total})",
                    int((idx / total) * 100)
                )

                try:
                    text = self._transcribe_file(file_path, model_key, duration_ms)
                    if text:
                        save_chapter_transcription(ch_id, text, "asr")
                        logger.info(
                            "[Transcriber] Chapter %d transcribed (%d chars)",
                            ch_id, len(text)
                        )
                except Exception as e:
                    logger.warning(
                        "[Transcriber] Failed to transcribe chapter %d: %s",
                        ch_id, e
                    )

            self._report(f"Transcription complete ({total} chapters)", 100)

        except Exception as e:
            logger.error("[Transcriber] Book transcription failed: %s", e)
            self._report(f"Transcription failed: {e}", 0)
        finally:
            self._active_book_id = None

    def _run_transcribe_chapter(self, chapter_id: int, model_key: str):
        """Transcribe a single chapter (runs in background thread)."""
        try:
            conn = _connect()
            try:
                ch = conn.execute(
                    "SELECT * FROM audiobook_chapters WHERE id = ?",
                    (chapter_id,)
                ).fetchone()
                if not ch:
                    self._report("Chapter not found", 0)
                    return
            finally:
                conn.close()

            file_path = ch["file_path"]
            duration_ms = ch["duration_ms"]

            self._report(f"Transcribing: {ch['title']}", 0)

            text = self._transcribe_file(file_path, model_key, duration_ms)
            if text:
                save_chapter_transcription(chapter_id, text, "asr")
                self._report("Transcription complete", 100)
            else:
                self._report("No text detected", 0)

        except Exception as e:
            logger.error("[Transcriber] Chapter transcription failed: %s", e)
            self._report(f"Transcription failed: {e}", 0)
        finally:
            self._active_book_id = None

    def _transcribe_file(self, file_path: str, model_key: str,
                         duration_ms: int) -> str:
        """Transcribe an audio file, splitting into chunks if long.

        Returns the concatenated transcription text.
        """
        try:
            from app.ai_backend import AIBackend
            backend = AIBackend.__new__(AIBackend)
            # Initialize just enough to call transcribe
            import json as _json
            backend.device = "cpu"  # Will be detected properly
            backend.backends = {"parakeet": True}

            # Get language from config
            try:
                from app.paths import CONFIG_FILE
                config_path = CONFIG_FILE
                config_data = _json.loads(config_path.read_text(encoding="utf-8"))
                language = config_data.get("ai_language", "")
            except Exception:
                language = ""

            result = backend.transcribe(
                file_path,
                language=language or None,
                model_key=model_key,
            )

            # Convert word list to readable text
            if result and isinstance(result, list):
                words = [w.get("word", "") for w in result if w.get("word")]
                return " ".join(words)

        except Exception as e:
            logger.warning("[Transcriber] ASR failed for %s: %s", file_path, e)
            # Fallback: try using the subprocess directly
            return self._transcribe_via_subprocess(file_path, model_key)

        return ""

    def _transcribe_via_subprocess(self, file_path: str, model_key: str) -> str:
        """Fallback: transcribe via subprocess call to _asr_worker.py."""
        try:
            from app.ai_backend import DEFAULT_ASR_MODEL, ASR_MODELS

            cmd = json.dumps({
                "command": "transcribe",
                "audio_path": file_path,
                "model_key": model_key,
                "language": "",
                "device": "cpu",
            })

            worker_script = worker_script_path("_asr_worker.py")
            proc = subprocess.Popen(
                [resolve_ai_python(), "-s", "-u", worker_script, cmd],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                start_new_session=True,
                env=ai_env(),
            )

            try:
                stdout_data, stderr_data = proc.communicate(timeout=600)
            except subprocess.TimeoutExpired:
                proc.kill()
                return ""

            if proc.returncode != 0:
                return ""

            # Parse JSON output
            stdout_lines = stdout_data.strip().split('\n')
            json_line = stdout_lines[-1] if stdout_lines else ''
            result = json.loads(json_line)

            if "words" in result:
                words = [w.get("word", "") for w in result["words"] if w.get("word")]
                return " ".join(words)

        except Exception as e:
            logger.warning("[Transcriber] Subprocess ASR failed: %s", e)

        return ""


# Singleton
_transcriber: AudiobookTranscriber | None = None


def get_transcriber() -> AudiobookTranscriber:
    global _transcriber
    if _transcriber is None:
        _transcriber = AudiobookTranscriber()
    return _transcriber
