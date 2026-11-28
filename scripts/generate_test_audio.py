#!/usr/bin/env python3
"""Regenerate the bundled BPM/key calibration test file.

The app ships app/test_audio/bpm_key_test.flac — a ~30s synthetic tone file
used to calibrate the per-song cost of BPM/key detection (so the UI can show
an informed time estimate). It's computer-generated, so it has no copyright
and needs no attribution.

The file is designed to exercise the real detection pipeline like music:
a steady 120 BPM pattern of short tonal bursts over an A-major-ish
progression, giving the tempo estimator clear onsets and the key estimator
real chroma content. Running the actual _detect_bpm/_detect_key on it should
yield ~120 BPM and ~A key.

Run:  python3 scripts/generate_test_audio.py
Output: app/test_audio/bpm_key_test.flac
"""

import sys
from pathlib import Path

import numpy as np
import soundfile as sf

SR = 22050          # matches _extract_audio_sample's -ar 22050
DUR = 30.0          # matches the 30s excerpt the detector analyzes
BPM = 120.0
BEAT = 60.0 / BPM   # 0.5s per beat
NOTE_LEN = 0.18
NOTES = [220.0, 220.0, 246.94, 261.63, 220.0, 246.94, 293.66, 261.63]


def main() -> None:
    n = int(SR * DUR)
    t = np.arange(n) / SR
    x = np.zeros(n)
    for i in range(int(DUR / BEAT)):
        note = NOTES[i % len(NOTES)]
        start = int(i * BEAT * SR)
        length = int(NOTE_LEN * SR)
        if start + length > n:
            break
        tt = t[start:start + length] - t[start]
        tone = (
            0.6 * np.sin(2 * np.pi * note * tt)
            + 0.25 * np.sin(2 * np.pi * note * 2 * tt)
            + 0.1 * np.sin(2 * np.pi * note * 3 * tt)
        )
        env = np.minimum(1.0, tt / 0.008) * np.exp(-tt * 7)
        x[start:start + length] += tone * env
    x = x / (np.max(np.abs(x)) + 1e-9) * 0.8

    out = Path(__file__).resolve().parent.parent / "app" / "test_audio" / "bpm_key_test.flac"
    out.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(out), x, SR, format="FLAC", subtype="PCM_16")
    print(f"wrote {out} ({out.stat().st_size} bytes)")


if __name__ == "__main__":
    sys.exit(main())
