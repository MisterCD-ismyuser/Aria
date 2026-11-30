import json
import platform
import sqlite3
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from app import diagnostics


class DiagnosticsTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="aria-test-diagnostics-")
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.data = self.root / "data"
        self.state = self.root / "state"
        self.covers = self.data / "covers"
        self.backups = self.data / "backups"
        self.auto_time = self.data / "auto-time-venv"
        self.db = self.data / "library.db"
        self.config = self.root / "config.json"
        self.output = self.root / "diagnostics.zip"
        self.data.mkdir()
        self.state.mkdir()
        self.covers.mkdir()
        self.backups.mkdir()

        conn = sqlite3.connect(str(self.db))
        try:
            conn.executescript("""
                CREATE TABLE songs (artist TEXT, album TEXT);
                CREATE TABLE playlists (id INTEGER PRIMARY KEY);
                CREATE TABLE lyrics (song_id INTEGER PRIMARY KEY);
                INSERT INTO songs VALUES ('Artist A', 'Album A');
                INSERT INTO songs VALUES ('Artist B', 'Album B');
                INSERT INTO playlists DEFAULT VALUES;
                INSERT INTO lyrics VALUES (1);
            """)
            conn.commit()
        finally:
            conn.close()
        self.config.write_text(json.dumps({"crossfade_seconds": 0, "app_font": "default"}), encoding="utf-8")
        (self.data / "aria-launch.log").write_text("launch log\n", encoding="utf-8")
        (self.state / "aria.log").write_text("app log\n", encoding="utf-8")
        (self.state / "aria.log.1").write_text("old app log\n", encoding="utf-8")
        (self.state / "aria-error.log").write_text("error log\n", encoding="utf-8")
        (self.state / "aria-error.log.1").write_text("old error log\n", encoding="utf-8")
        (self.state / "mpv-aria-mpv-a.log").write_text("mpv log\n", encoding="utf-8")

        self._patches = [
            patch.object(diagnostics, "DATA_DIR", self.data),
            patch.object(diagnostics, "STATE_DIR", self.state),
            patch.object(diagnostics, "DB_FILE", self.db),
            patch.object(diagnostics, "CONFIG_FILE", self.config),
            patch.object(diagnostics, "COVERS_DIR", self.covers),
            patch.object(diagnostics, "BACKUPS_DIR", self.backups),
            patch.object(diagnostics, "AUTO_TIME_VENV_DIR", self.auto_time),
        ]
        for p in self._patches:
            p.start()
            self.addCleanup(p.stop)

    def test_diagnostics_zip_has_info_and_logs_but_not_database(self):
        result = diagnostics.create_diagnostics_zip(self.output)
        self.assertTrue(result["ok"])
        self.assertEqual(result["path"], str(self.output))

        with zipfile.ZipFile(self.output) as zf:
            names = set(zf.namelist())
            self.assertIn("README.txt", names)
            self.assertIn("diagnostics.json", names)
            self.assertIn("logs/aria.log", names)
            self.assertIn("logs/aria.log.1", names)
            self.assertIn("logs/aria-error.log", names)
            self.assertIn("logs/aria-error.log.1", names)
            self.assertIn("logs/aria-launch.log", names)
            self.assertIn("logs/mpv-aria-mpv-a.log", names)
            self.assertNotIn("library.db", names)
            info = json.loads(zf.read("diagnostics.json").decode("utf-8"))

        self.assertEqual(info["library"]["songs"], 2)
        self.assertEqual(info["library"]["artists"], 2)
        self.assertEqual(info["library"]["albums"], 2)
        self.assertEqual(info["library"]["playlists"], 1)
        self.assertEqual(info["library"]["lyrics_rows"], 1)
        self.assertEqual(info["config"]["app_font"], "default")
        self.assertEqual(info["config"]["crossfade_seconds"], 0)
        self.assertIn("logs/aria.log", info["logs"])
        self.assertIn("logs/aria-error.log", info["logs"])

    def test_diagnostics_redacts_personal_paths_and_names(self):
        home = Path.home()
        library = self.root / "Music Private"
        self.config.write_text(json.dumps({"library_folders": [str(library)]}), encoding="utf-8")
        (self.state / "aria.log").write_text(
            f"load {home}/Music/private.mp3 user={home.name} host={platform.node()} "
            f"library={library}/Album/song.flac\n",
            encoding="utf-8",
        )

        result = diagnostics.create_diagnostics_zip(self.output)
        self.assertTrue(result["ok"])
        with zipfile.ZipFile(self.output) as zf:
            log = zf.read("logs/aria.log").decode("utf-8")
            info = json.loads(zf.read("diagnostics.json").decode("utf-8"))

        self.assertIn("~/Music/private.mp3", log)
        self.assertIn("<user>", log)
        self.assertIn("<host>", log)
        self.assertIn("<library>/Album/song.flac", log)
        self.assertNotIn(str(library), log)
        self.assertNotIn(str(home), log)
        self.assertEqual(info["config"]["library_folders"], ["<path>"])
        self.assertIn("redaction", info)

    def test_diagnostics_does_not_include_queue_contents_or_alarms(self):
        self.config.write_text(json.dumps({
            "playlist": json.dumps({
                "items": [{"title": "Private Song", "artist": "Private Artist", "file_path": "/home/name/song.mp3"}],
                "currentIndex": 0,
            }),
            "sleep_entries": [{"name": "Private alarm", "target": "23:00"}],
            "wake_entries": [{"name": "Private wake", "target": "07:00"}],
        }), encoding="utf-8")

        result = diagnostics.create_diagnostics_zip(self.output)
        self.assertTrue(result["ok"])
        with zipfile.ZipFile(self.output) as zf:
            raw = zf.read("diagnostics.json").decode("utf-8")
            info = json.loads(raw)

        self.assertNotIn("Private Song", raw)
        self.assertNotIn("Private Artist", raw)
        self.assertNotIn("/home/name/song.mp3", raw)
        self.assertNotIn("Private alarm", raw)
        self.assertNotIn("Private wake", raw)
        self.assertEqual(info["config"]["playlist"], {"items": 1, "current_index": 0})
        self.assertEqual(info["config"]["sleep_entries"], {"count": 1})
        self.assertEqual(info["config"]["wake_entries"], {"count": 1})

    def test_diagnostics_logs_are_capped(self):
        big = self.state / "aria.log"
        big.write_bytes(b"x" * (diagnostics._MAX_LOG_BYTES + 5000))
        result = diagnostics.create_diagnostics_zip(self.output)
        self.assertTrue(result["ok"])
        with zipfile.ZipFile(self.output) as zf:
            self.assertLessEqual(len(zf.read("logs/aria.log")), diagnostics._MAX_LOG_BYTES)


if __name__ == "__main__":
    unittest.main()
