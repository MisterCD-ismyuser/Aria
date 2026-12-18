import json
import sqlite3
import sys
import tempfile
import types
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

# app.library imports app.metadata only for _parse_token_set and (lazily)
# init_enhancement_queue. A tiny stub keeps these DB tests free of PyQt6 and
# keeps every test path inside a TemporaryDirectory.
_FAKE_METADATA = types.ModuleType("app.metadata")


def _parse_token_set(value):
    return {part.strip().lower() for part in str(value or "").replace(";", ",").split(",") if part.strip()}


_FAKE_METADATA._parse_token_set = _parse_token_set
_FAKE_METADATA.init_enhancement_queue = lambda: None

_ORIGINAL_METADATA = sys.modules.get("app.metadata")
sys.modules["app.metadata"] = _FAKE_METADATA

from app import app_backup  # noqa: E402
from app import library  # noqa: E402


def tearDownModule():
    if _ORIGINAL_METADATA is not None:
        sys.modules["app.metadata"] = _ORIGINAL_METADATA
    else:
        sys.modules.pop("app.metadata", None)


def _write_db(path: Path, value: str) -> None:
    conn = sqlite3.connect(str(path))
    try:
        conn.execute("CREATE TABLE IF NOT EXISTS test_values (value TEXT NOT NULL)")
        conn.execute("DELETE FROM test_values")
        conn.execute("INSERT INTO test_values (value) VALUES (?)", (value,))
        conn.commit()
    finally:
        conn.close()


def _read_db(path: Path) -> str:
    conn = sqlite3.connect(str(path))
    try:
        row = conn.execute("SELECT value FROM test_values").fetchone()
        return str(row[0]) if row else ""
    finally:
        conn.close()


class AppBackupTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="aria-test-backup-")
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.db = self.root / "library.db"
        self.config = self.root / "config.json"
        self.covers = self.root / "covers"
        self.backups = self.root / "backups"
        self.covers.mkdir()
        (self.covers / "artist.jpg").write_bytes(b"cover-original")
        _write_db(self.db, "original")
        self.config.write_text(json.dumps({"test": "original"}), encoding="utf-8")

        self._patches = [
            patch.object(app_backup, "BACKUPS_DIR", self.backups),
            patch.object(app_backup, "CONFIG_FILE", self.config),
            patch.object(app_backup, "COVERS_DIR", self.covers),
            patch.object(app_backup, "_SQLITE_FILES", ((self.db, "library.db"),)),
            patch.object(app_backup, "_PLAIN_FILES", ((self.config, "config.json"),)),
        ]
        for p in self._patches:
            p.start()
            self.addCleanup(p.stop)

    def test_backup_and_restore_use_only_temp_paths(self):
        self.assertTrue(app_backup.create_backup())
        latest = self.backups / app_backup.BACKUP_NAME
        self.assertTrue(latest.is_file())
        self.assertTrue(app_backup._zip_healthy(latest))

        _write_db(self.db, "changed")
        self.config.write_text(json.dumps({"test": "changed"}), encoding="utf-8")
        (self.covers / "artist.jpg").write_bytes(b"cover-changed")

        self.assertTrue(app_backup.restore_from_slot("latest"))
        self.assertEqual(_read_db(self.db), "original")
        self.assertEqual(json.loads(self.config.read_text(encoding="utf-8")), {"test": "original"})
        self.assertEqual((self.covers / "artist.jpg").read_bytes(), b"cover-original")

    def test_restore_missing_backup_returns_false(self):
        self.assertFalse(app_backup.restore_from_slot("latest"))

    def test_zip_health_rejects_non_backup_zip(self):
        bad = self.backups / "bad.zip"
        self.backups.mkdir(parents=True, exist_ok=True)
        bad.write_bytes(b"not a zip")
        self.assertFalse(app_backup._zip_healthy(bad))


class LibraryDbSafetyTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="aria-test-library-")
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.data_dir = self.root / "data"
        self.db = self.data_dir / "library.db"
        self.music = self.root / "music"
        self.music.mkdir()

        self._patches = [
            patch.object(library, "_DB_DIR", self.data_dir),
            patch.object(library, "_DB_FILE", self.db),
        ]
        for p in self._patches:
            p.start()
            self.addCleanup(p.stop)
        library.init_db()
        # The real metadata module creates this table; the test stub does not.
        conn = sqlite3.connect(str(self.db))
        try:
            conn.execute("CREATE TABLE IF NOT EXISTS enhancement_queue (song_id INTEGER PRIMARY KEY)")
            conn.commit()
        finally:
            conn.close()
        self.assertIn(self.root.resolve(), self.db.resolve().parents)

    def _insert_audio(self, name: str = "song.mp3") -> Path:
        path = self.music / name
        path.write_bytes(b"")
        library.insert_song({
            "title": path.stem,
            "artist": "Test Artist",
            "album": "Test Album",
            "file_path": str(path),
            "file_name": path.name,
            "format": path.suffix.lstrip("."),
            "duration_ms": 1000,
        })
        return path

    def test_song_update_and_lyrics_round_trip(self):
        path = self._insert_audio()
        song = library.get_song_by_path(str(path))
        self.assertIsNotNone(song)
        self.assertTrue(library.update_song(song["id"], title="Changed"))
        self.assertEqual(library.get_song(song["id"])["title"], "Changed")

        library.update_lyrics(song["id"], "[00:00.00]Hello", "local", "lrc")
        content, fmt = library.get_lyrics(song["id"], "local")
        self.assertEqual(content, "[00:00.00]Hello")
        self.assertEqual(fmt, "lrc")

    def test_clear_lyrics_cache_only_clears_requested_source(self):
        path = self._insert_audio()
        song = library.get_song_by_path(str(path))
        library.update_lyrics(song["id"], "local lyrics", "local", "lrc")
        library.update_lyrics(song["id"], "wrong online lyrics", "online", "lrc")
        library.set_last_source(song["id"], "online")

        self.assertTrue(library.clear_lyrics_cache(song["id"], "online"))
        local_content, local_fmt = library.get_lyrics(song["id"], "local")
        online_content, online_fmt = library.get_lyrics(song["id"], "online")
        self.assertEqual((local_content, local_fmt), ("local lyrics", "lrc"))
        self.assertEqual((online_content, online_fmt), ("", ""))
        self.assertEqual(library.get_last_source(song["id"]), "")

    def test_record_play_writes_event_and_purges_it_with_the_song(self):
        path = self._insert_audio()
        song = library.get_song_by_path(str(path))
        when = datetime.now().isoformat()
        library.record_play(song["id"], when)
        conn = sqlite3.connect(str(self.db))
        try:
            count = conn.execute("SELECT COUNT(*) FROM play_events").fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(count, 1)
        self.assertEqual(library.get_song(song["id"])["play_count"], 1)
        self.assertTrue(library.delete_song(song["id"]))
        conn = sqlite3.connect(str(self.db))
        try:
            count = conn.execute("SELECT COUNT(*) FROM play_events").fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(count, 0)

    def test_rediscover_uses_play_events_and_ignores_legacy_counts(self):
        now = datetime.now()

        def add_song(name, times, rating=0):
            path = self._insert_audio(name)
            song = library.get_song_by_path(str(path))
            for stamp in times:
                library.record_play(song["id"], stamp.isoformat())
            if rating:
                library.update_song(song["id"], rating=rating)
            return song

        strong_times = [now - timedelta(days=45) + timedelta(days=i) for i in range(15)]
        weak_times = [now - timedelta(days=45) + timedelta(days=i) for i in range(14)]
        recent_times = [now - timedelta(days=20) + timedelta(days=i) for i in range(10)]
        strong = add_song("strong.mp3", strong_times)
        add_song("weak.mp3", weak_times)
        add_song("recent.mp3", recent_times)
        disliked = add_song("disliked.mp3", strong_times, rating=1)
        legacy_path = self._insert_audio("legacy.mp3")
        legacy = library.get_song_by_path(str(legacy_path))
        library.update_song(legacy["id"], play_count=50, last_played=(now - timedelta(days=60)).isoformat())

        results = library.get_rediscover_songs(min_peak=15, dormant_days=30)
        ids = [item["id"] for item in results]
        self.assertEqual(ids, [strong["id"]])
        self.assertNotIn(disliked["id"], ids)
        self.assertNotIn(legacy["id"], ids)
        self.assertEqual(results[0]["peak_14d"], 15)
        self.assertGreaterEqual(results[0]["days_since_played"], 30)

    def test_purge_missing_files_removes_only_missing_rows(self):
        present = self._insert_audio("present.mp3")
        missing = self._insert_audio("missing.mp3")
        missing.unlink()

        stats = library.purge_missing_files()
        self.assertEqual(stats["purged"], 1)
        self.assertIsNotNone(library.get_song_by_path(str(present)))
        self.assertIsNone(library.get_song_by_path(str(missing)))

    def test_old_database_survives_schema_migration(self):
        legacy_dir = self.root / "legacy-data"
        legacy_db = legacy_dir / "library.db"
        legacy_dir.mkdir()
        audio = legacy_dir / "legacy.mp3"
        audio.write_bytes(b"")
        conn = sqlite3.connect(str(legacy_db))
        try:
            conn.execute(
                "CREATE TABLE songs ("
                "id INTEGER PRIMARY KEY AUTOINCREMENT, "
                "title TEXT NOT NULL DEFAULT '', "
                "artist TEXT NOT NULL DEFAULT '', "
                "album TEXT NOT NULL DEFAULT '', "
                "file_path TEXT NOT NULL UNIQUE, "
                "file_name TEXT NOT NULL DEFAULT '', "
                "format TEXT NOT NULL DEFAULT '', "
                "duration_ms INTEGER NOT NULL DEFAULT 0, "
                "rating INTEGER NOT NULL DEFAULT 0, "
                "favorite INTEGER NOT NULL DEFAULT 0, "
                "has_word_timings INTEGER NOT NULL DEFAULT 0, "
                "play_count INTEGER NOT NULL DEFAULT 0, "
                "last_played TEXT, "
                "date_added TEXT)"
            )
            conn.execute(
                "INSERT INTO songs (title, artist, album, file_path, file_name, format, date_added) "
                "VALUES ('Legacy Song', 'Legacy Artist', 'Legacy Album', ?, 'legacy.mp3', 'mp3', '2020-01-01')",
                (str(audio),),
            )
            conn.commit()
        finally:
            conn.close()

        with patch.object(library, "_DB_DIR", legacy_dir), patch.object(library, "_DB_FILE", legacy_db):
            library.init_db()
            conn = sqlite3.connect(str(legacy_db))
            try:
                columns = {row[1] for row in conn.execute("PRAGMA table_info(songs)").fetchall()}
            finally:
                conn.close()
            self.assertTrue({"genre", "cover_art_path", "exclude_from_smart_dj", "artist_inferred"} <= columns)
            song = library.get_song_by_path(str(audio))
            self.assertIsNotNone(song)
            self.assertEqual(song["title"], "Legacy Song")
            self.assertEqual(song["artist"], "Legacy Artist")

    def test_import_folder_adds_files_and_purges_removed_ones(self):
        audio = self.music / "imported.mp3"
        audio.write_bytes(b"")
        fake_meta = {
            "title": "Imported",
            "artist": "Artist",
            "album": "Album",
            "genre": "",
            "year": None,
            "bpm": None,
            "key_signature": "",
            "track_num": 1,
            "duration_ms": 1000,
            "cover_art_path": "",
        }
        with patch.object(library, "_extract_metadata", return_value=fake_meta):
            first = json.loads(library.import_folder(str(self.music)))
            self.assertEqual(first["imported"], 1)
            self.assertIsNotNone(library.get_song_by_path(str(audio)))

            audio.unlink()
            second = json.loads(library.import_folder(str(self.music)))
            self.assertEqual(second["removed"], 1)
            self.assertIsNone(library.get_song_by_path(str(audio)))


if __name__ == "__main__":
    unittest.main()
