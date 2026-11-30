"""Auto-Time memory planning: configurable cap, job estimates, CPU threads.

CPU ASR/separation can allocate far more than expected (PyTorch/MKL thread
arenas, model buffers). On a low-RAM machine that can trigger the kernel OOM
killer, which may take the whole session down. This module provides:

  * the user's configured memory limit (Auto = 60% of RAM) and CPU thread cap,
  * a rough per-job memory estimate used to warn before starting,
  * the effective cap the worker watchdog enforces (see auto_time_backend).

Config keys (Settings -> Lyrics -> Auto-Time):
  auto_time_memory_limit_mb : 0 = Auto (60%), -1 = Unlimited, else megabytes
  auto_time_cpu_threads     : 0 = Auto (min(4, cores)), else a thread count
"""

from __future__ import annotations

import json
import os

# Measured full-process peaks (MB) with the ffmpeg-decoded 16 kHz path.
# Chunk size barely changes the floor: torch + model dominates (~4.1 GB on
# torch 2.6.0+cpu, ~3.5 GB on 2.10.0+cpu for whisper-small). Used to warn and
# to choose a block size, never to hard-fail.
_ASR_PEAK_MB = {
    "whisper_small": 4200,
    "parakeet_0.6B": 5000,
    "qwen3_0.6B": 5000,
    "parakeet_1.1B": 7000,
    "qwen3_1.7B": 7000,
}
_SEP_PEAK_MB = {
    "htdemucs": 1800,
    "htdemucs_ft": 3500,
    "roformer": 6000,
}
_DEFAULT_ASR_MB = 5000
_DEFAULT_SEP_MB = 2000
# Rough VRAM needs for the separator (used only on GPU, to avoid OOM on small
# cards). The ASR model has its own floors in auto_time_backend.ASR_VRAM_FLOORS_MB.
_SEP_VRAM_MB = {
    "htdemucs": 2500,
    "htdemucs_ft": 3500,
    "roformer": 5000,
}
_RESERVE_MB = 2048      # leave room for Aria + the desktop
_MIN_CAP_MB = 1536


def _config() -> dict:
    try:
        from app.paths import CONFIG_FILE
        if CONFIG_FILE.is_file():
            return json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    except Exception:
        pass
    return {}


def memory_limit_setting() -> int:
    """0 = Auto, -1 = Unlimited, else megabytes."""
    try:
        return int(_config().get("auto_time_memory_limit_mb", 0) or 0)
    except Exception:
        return 0


def cpu_threads_setting() -> int:
    """0 = Auto, else an explicit thread count."""
    try:
        v = int(_config().get("auto_time_cpu_threads", 0) or 0)
        return v if v > 0 else 0
    except Exception:
        return 0


def _meminfo_mb() -> tuple[float, float]:
    """(total_mb, available_mb) from /proc/meminfo; (0, 0) if unavailable."""
    total = avail = 0.0
    try:
        with open("/proc/meminfo", encoding="ascii") as f:
            for line in f:
                parts = line.split()
                if len(parts) < 2:
                    continue
                if parts[0] == "MemTotal:":
                    total = int(parts[1]) / 1024.0
                elif parts[0] == "MemAvailable:":
                    avail = int(parts[1]) / 1024.0
    except Exception:
        pass
    if total <= 0:
        try:
            total = (os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")) / (1024 * 1024)
            avail = avail or total
        except Exception:
            pass
    return total, avail


def total_mb() -> float:
    return _meminfo_mb()[0]


def available_mb() -> float:
    return _meminfo_mb()[1]


def effective_cap_mb() -> int | None:
    """The memory cap the watchdog enforces, or None for unlimited.

    Auto = 60% of total RAM, clamped to (available - 2 GB). A user-set value is
    also clamped so choosing an overly high limit cannot itself OOM the system.
    """
    setting = memory_limit_setting()
    if setting == -1:
        return None
    total, avail = _meminfo_mb()
    if setting == 0:
        if total <= 0:
            return None  # can't measure -> don't guess
        cap = int(total * 0.6)
    else:
        cap = int(setting)
    if avail > 0:
        cap = min(cap, int(avail - _RESERVE_MB))
    return max(cap, _MIN_CAP_MB)


def estimate_job_mb(model_key: str, use_demucs: bool,
                    separator_type: str = "demucs",
                    demucs_model: str = "htdemucs") -> int:
    """Largest worker peak. Separation and ASR run sequentially, and the cap
    is enforced per worker, so the relevant number is the max, not the sum."""
    asr = _ASR_PEAK_MB.get(model_key, _DEFAULT_ASR_MB)
    if not use_demucs:
        return asr
    key = "roformer" if separator_type == "roformer" else (demucs_model or "htdemucs")
    return max(asr, _SEP_PEAK_MB.get(key, _DEFAULT_SEP_MB))


def format_mb(mb: float | int | None) -> str:
    if not mb:
        return "Unlimited"
    mb = float(mb)
    if mb >= 1024:
        return f"{mb / 1024:.1f} GB"
    return f"{int(mb)} MB"


def memory_plan(model_key: str, use_demucs: bool,
                separator_type: str = "demucs",
                demucs_model: str = "htdemucs") -> dict:
    """Everything the UI needs to warn before (or describe) a run."""
    setting = memory_limit_setting()
    cap = effective_cap_mb()
    est = estimate_job_mb(model_key, use_demucs, separator_type, demucs_model)
    low = cap is not None and cap < est
    return {
        "limit_setting_mb": setting,
        "effective_cap_mb": cap,
        "cap_label": format_mb(cap),
        "estimated_mb": est,
        "estimate_label": format_mb(est),
        "low": low,
        "unlimited": setting == -1,
        "threads": cpu_threads_setting(),
        "total_mb": int(total_mb()),
        "available_mb": int(available_mb()),
    }


def plan_for_run(model_key: str, use_demucs: bool,
                 separator_type: str = "demucs",
                 demucs_model: str = "htdemucs",
                 device: str = "cpu",
                 vram_mb: int = 0) -> dict:
    """Pick a plan that fits the memory budget, adapting before the run.

    CPU: the cap is host RAM, so reduce threads, turn separation off when it
    doesn't fit, and process audio in blocks.

    GPU: host RAM is not the constraint; VRAM is. Chunk the audio based on the
    card's VRAM (a 4 GB GTX 1650 works, just in smaller blocks). The VRAM
    pre-flight in web_bridge still refuses models that don't fit at all.

    `fits` is False only when even transcription alone can't fit (CPU).
    """
    cap = effective_cap_mb()
    notes: list[str] = []
    setting_threads = cpu_threads_setting()  # 0 = Auto
    host_adapt = bool(cap) and device == "cpu"

    if host_adapt:
        # Fewer threads -> far less PyTorch/MKL scratch memory.
        max_threads = 1 if cap < 4096 else (2 if cap < 8192 else 4)
        if setting_threads == 0:
            threads = max_threads
        else:
            threads = min(setting_threads, max_threads)

        asr_est = _ASR_PEAK_MB.get(model_key, _DEFAULT_ASR_MB)
        sep_key = "roformer" if separator_type == "roformer" else (demucs_model or "htdemucs")
        sep_est = _SEP_PEAK_MB.get(sep_key, _DEFAULT_SEP_MB)

        if use_demucs and sep_est > cap and asr_est <= cap:
            use_demucs = False
            notes.append("Vocal separation was turned off to stay within the memory limit.")
        fits = asr_est <= cap
        if not fits:
            notes.append(
                f"Even transcription alone needs about {format_mb(asr_est)}, "
                "above the memory limit.")
        if threads != (setting_threads or max_threads):
            notes.append(f"CPU threads reduced to {threads} to stay within the memory limit.")
    else:
        # GPU (or no cap): host-RAM adaptation does not apply.
        threads = setting_threads
        fits = True
        if device != "cpu" and use_demucs and vram_mb > 0:
            sep_key = ("roformer" if separator_type == "roformer"
                       else (demucs_model or "htdemucs"))
            sep_vram = _SEP_VRAM_MB.get(sep_key, 2000)
            if sep_vram > vram_mb:
                use_demucs = False
                notes.append(
                    f"Vocal separation was turned off: it needs about "
                    f"{format_mb(sep_vram)} of VRAM, more than this GPU has.")

    plan = memory_plan(model_key, use_demucs, separator_type, demucs_model)
    # Block size: on CPU it's mostly a speed knob (measured peak is ~flat from
    # 10-30 s). On GPU it keeps VRAM bounded on smaller cards.
    chunk_s = 0
    if host_adapt:
        if cap < 4200:
            chunk_s = 10
        elif cap < 5000:
            chunk_s = 20
        elif cap < 8192:
            chunk_s = 30
    elif device != "cpu":
        # VRAM-aware. Unknown VRAM -> 30 s (safe on most cards, still fast).
        if vram_mb <= 0:
            chunk_s = 30
        elif vram_mb >= 8000:
            chunk_s = 0
        elif vram_mb >= 4000:
            chunk_s = 30
        elif vram_mb >= 3000:
            chunk_s = 20
        elif vram_mb >= 2000:
            chunk_s = 15
        else:
            chunk_s = 10
    if chunk_s:
        where = "GPU's memory" if device != "cpu" else "memory limit"
        notes.append(f"Processing audio in {chunk_s}s blocks to stay within the {where}.")
    if device != "cpu":
        # The host-RAM warning doesn't apply to GPU runs; the VRAM pre-flight
        # in web_bridge is the relevant guard there.
        plan["low"] = False
    plan["device"] = device
    plan["vram_mb"] = int(vram_mb or 0)
    plan.update({
        "use_demucs": bool(use_demucs),
        "threads": int(threads),
        "chunk_s": int(chunk_s),
        "fits": bool(fits),
        "notes": notes,
    })
    return plan
