"""Lightweight BPM and musical-key estimation using only numpy + soundfile.

A drop-in replacement for the librosa-based detection in app/library.py that
keeps the packaged app small (no librosa / numba / llvmlite / scipy). The
algorithms mirror librosa's approach:

  - BPM: spectral-flux onset envelope -> autocorrelation -> best period in
    the 60-200 BPM range (reinforced over harmonics to avoid octave errors).
  - Key: STFT-magnitude chroma (12 pitch classes) -> mean over time -> argmax.

Callers pass a mono float array `y` at sample rate `sr`. In Aria, samples are
already extracted as 22050 Hz mono WAVs by _extract_audio_sample().
"""

import numpy as np

SR = 22050          # analysis sample rate
N_FFT = 2048        # STFT frame size (matches librosa.feature defaults)
HOP = 512           # STFT hop size
MIN_BPM = 60.0
MAX_BPM = 200.0

_KEYS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


def _stft_mag(y: np.ndarray, n_fft: int = N_FFT, hop: int = HOP) -> np.ndarray:
    """Return the magnitude STFT of a real signal as (n_frames, n_freq)."""
    if len(y) < n_fft:
        y = np.pad(y, (0, n_fft - len(y)))
    window = np.hanning(n_fft)
    n_frames = 1 + (len(y) - n_fft) // hop
    idx = np.arange(n_fft)[None, :] + hop * np.arange(n_frames)[:, None]
    frames = y[idx] * window[None, :]
    return np.abs(np.fft.rfft(frames, axis=1))


def _onset_envelope(y: np.ndarray, sr: float = SR) -> np.ndarray:
    """Onset-strength envelope (lag-2 spectral flux, median-filtered).

    Mirrors librosa's onset_strength: positive differences of the STFT
    magnitude over a small lag, summed across frequency, then smoothed.
    """
    mag = _stft_mag(y)
    lag = 2
    flux = np.zeros(mag.shape[0])
    if mag.shape[0] > lag:
        diff = mag[lag:] - mag[:-lag]
        flux[lag:] = np.sum(np.maximum(diff, 0.0), axis=1)
    # 3-point median filter
    from numpy.lib.stride_tricks import sliding_window_view
    if len(flux) >= 3:
        flux[1:-1] = np.median(sliding_window_view(flux, 3), axis=1)
    return flux


def estimate_tempo(y: np.ndarray, sr: float = SR) -> float | None:
    """Estimate BPM from a mono audio array. Returns float or None.

    Scores each candidate in the 60-200 BPM range by the sum of the
    autocorrelation at its first few harmonic lags (captures the fundamental
    period), weighted by a gentle Gaussian prior centered at 120 BPM (most
    music sits near there; widens agreement on ambiguous/syncopated tracks).
    A greedy octave-resolution step prefers the doubled/halved candidate only
    when it has clearly stronger harmonic support.
    """
    env = _onset_envelope(y, sr)
    n = len(env)
    if n < 16:
        return None

    frame_rate = sr / HOP  # envelope lives at frame rate, not sample rate

    env = env - float(np.min(env))
    emax = float(np.max(env))
    if emax <= 0:
        return None
    env = env / emax

    ac = np.fft.irfft(np.abs(np.fft.rfft(env)) ** 2, n)
    ac = ac / (ac[0] + 1e-12)

    def _comb(bpm: float, harmonics: int = 6) -> float:
        lag = frame_rate * 60.0 / bpm
        score = 0.0
        k = 1
        while k <= harmonics:
            l = int(round(lag * k))
            if l >= n:
                break
            score += ac[l]
            k += 1
        return score

    best_bpm: float | None = None
    best_score = -1.0
    for bpm in range(int(MIN_BPM), int(MAX_BPM) + 1):
        score = _comb(bpm)
        score *= np.exp(-0.5 * ((bpm - 120.0) / 100.0) ** 2)
        if score > best_score:
            best_score = score
            best_bpm = float(bpm)

    if best_bpm is None:
        return None

    # Greedy octave resolution: prefer a doubled/halved candidate only if it
    # has substantially stronger harmonic support.
    candidates = {best_bpm: _comb(best_bpm)}
    double = 2 * best_bpm
    half = best_bpm / 2
    if double <= MAX_BPM:
        candidates[double] = _comb(double)
    if half >= MIN_BPM:
        candidates[half] = _comb(half)
    ranked = sorted(candidates.items(), key=lambda kv: -kv[1])
    if len(ranked) >= 2 and ranked[0][1] > 1.5 * ranked[1][1]:
        best_bpm = ranked[0][0]

    return round(best_bpm, 1)


def estimate_key(y: np.ndarray, sr: float = SR) -> str | None:
    """Estimate the musical key (tonic) as a pitch-class name or None.

    Uses a log-compressed, frame-normalized STFT chromagram restricted to a
    mid-frequency band, averaged over time, then takes the strongest pitch
    class. Mirrors the app's prior argmax behavior; key estimates on dense,
    vocal-heavy mixes are inherently approximate.
    """
    mag = _stft_mag(y)
    mag = np.log1p(mag)  # compress loudness so bass doesn't dominate
    freqs = np.fft.rfftfreq(N_FFT, 1.0 / sr)
    with np.errstate(divide="ignore", invalid="ignore"):
        midi = 69 + 12 * np.log2(np.where(freqs > 0, freqs, 1.0) / 440.0)
    midi = np.round(midi).astype(int)
    valid = (midi > 0) & (midi < 128)
    chroma_bin = np.mod(midi, 12)
    band = valid & (freqs >= 80.0) & (freqs <= 3000.0)

    chroma = np.zeros((12, mag.shape[0]))
    for c in range(12):
        mask = band & (chroma_bin == c)
        if mask.any():
            chroma[c] = mag[:, mask].sum(axis=1)

    # Normalize each frame so loud frames don't dominate the average.
    frame_sums = chroma.sum(axis=0, keepdims=True)
    frame_sums[frame_sums < 1e-9] = 1.0
    chroma = chroma / frame_sums

    mean_chroma = np.mean(chroma, axis=1)
    idx = int(np.argmax(mean_chroma))
    return _KEYS[idx % 12]
