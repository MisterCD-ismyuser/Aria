import tempfile
import unittest
from pathlib import Path

from app.cd.audio_burn import _write_toc


class AudioBurnTocTests(unittest.TestCase):
    def _write(self, text_write: bool) -> str:
        with tempfile.TemporaryDirectory(prefix="aria-test-toc-") as td:
            root = Path(td)
            wavs = [root / "01.wav", root / "02.wav"]
            for wav in wavs:
                wav.write_bytes(b"")
            toc = root / "audio.toc"
            _write_toc(toc, [
                {"title": "First", "artist": "Artist"},
                {"title": "Second", "artist": "Artist"},
            ], wavs, {"title": "Disc", "artist": "Artist", "text_write": text_write})
            return toc.read_text(encoding="utf-8")

    def test_cd_text_is_written_when_enabled(self):
        text = self._write(True)
        self.assertIn("CD_TEXT {", text)
        self.assertIn('TITLE "Disc"', text)
        self.assertIn('TITLE "First"', text)
        self.assertIn('TITLE "Second"', text)

    def test_cd_text_is_omitted_when_disabled(self):
        text = self._write(False)
        self.assertNotIn("CD_TEXT", text)
        self.assertNotIn('TITLE "Disc"', text)
        self.assertNotIn('TITLE "First"', text)
        self.assertEqual(text.count("TRACK AUDIO"), 2)


if __name__ == "__main__":
    unittest.main()
