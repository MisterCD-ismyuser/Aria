import os
import tempfile
import unittest
from pathlib import Path
from urllib.parse import quote

from app.file_associations import (
    AUDIO_EXTENSIONS,
    DESKTOP_FILE_NAME,
    MIME_BY_EXT,
    desktop_mime_types,
    open_paths_from_argv,
)

ROOT = Path(__file__).resolve().parent.parent


class FileAssociationTests(unittest.TestCase):
    def test_all_supported_audio_extensions_have_mime_types(self):
        self.assertEqual(AUDIO_EXTENSIONS, set(MIME_BY_EXT))
        for ext, mimes in MIME_BY_EXT.items():
            self.assertTrue(ext.startswith("."))
            self.assertTrue(mimes)
        for ext in (".ape", ".tta", ".tak", ".wv", ".aif", ".oga", ".mka", ".w64", ".caf", ".mp1", ".mp2", ".spx", ".dsf"):
            self.assertIn(ext, AUDIO_EXTENSIONS)

    def test_desktop_mime_list_contains_key_types(self):
        value = desktop_mime_types()
        self.assertTrue(value.endswith(";"))
        for mime in (
            "audio/mpeg",
            "audio/flac",
            "audio/mp4",
            "audio/ogg",
            "audio/opus",
            "audio/x-ms-wma",
        ):
            self.assertIn(mime + ";", value)

    def test_packaged_desktop_entry_matches_runtime_mime_list(self):
        text = (ROOT / "public" / "aria.desktop").read_text(encoding="utf-8")
        self.assertIn("MimeType=" + desktop_mime_types(), text)
        self.assertIn("Exec=aria %U", text)

    def test_open_paths_handles_urls_flags_and_separator(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            song = base / "My Song.mp3"
            flac = base / "track.flac"
            text_file = base / "notes.txt"
            odd = base / "-odd.mp3"
            song.write_bytes(b"")
            flac.write_bytes(b"")
            text_file.write_bytes(b"")
            odd.write_bytes(b"")

            args = [
                "aria",
                "file://" + quote(str(song)),
                "--unknown-option",
                "xcb",
                str(flac),
                str(text_file),
                "--",
                str(odd),
            ]
            paths = open_paths_from_argv(args)

            self.assertEqual(paths, [
                str(song.resolve()),
                str(flac.resolve()),
                str(text_file.resolve()),
                str(odd.resolve()),
            ])

    def test_open_paths_ignores_option_value_that_is_not_a_file(self):
        with tempfile.TemporaryDirectory() as td:
            song = Path(td) / "song.mp3"
            song.write_bytes(b"")
            paths = open_paths_from_argv(["aria", "-platform", "xcb", str(song)])
            self.assertEqual(paths, [str(song.resolve())])

    def test_open_paths_supports_relative_paths(self):
        old_cwd = os.getcwd()
        with tempfile.TemporaryDirectory() as td:
            try:
                os.chdir(td)
                Path("song.mp3").write_bytes(b"")
                paths = open_paths_from_argv(["aria", "song.mp3"])
                self.assertEqual(paths, [str((Path(td) / "song.mp3").resolve())])
            finally:
                os.chdir(old_cwd)

    def test_desktop_filename_is_stable(self):
        self.assertEqual(DESKTOP_FILE_NAME, "aria.desktop")


if __name__ == "__main__":
    unittest.main()
