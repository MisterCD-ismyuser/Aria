"""BPM/key analysis calibration.

Uses the bundled synthetic test file (app/test_audio/bpm_key_test.flac) to
measure the per-song cost of the real detection pipeline (ffmpeg 30s extract +
tempo/key DSP). The result feeds time estimates in the metadata tab and the
import dialog so the user can make an informed choice.
"""

import sys
from pathlib import Path

TEST_AUDIO_NAME = "bpm_key_test.flac"


def test_audio_path() -> Path | None:
    """Return the bundled calibration file, or None if not present."""
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        cand = Path(meipass) / "test_audio" / TEST_AUDIO_NAME
        if cand.is_file():
            return cand
    cand = Path(__file__).resolve().parent / "test_audio" / TEST_AUDIO_NAME
    return cand if cand.is_file() else None
