"""Standalone ASR worker — runs in a subprocess to isolate NeMo/transformers
from QtWebEngine's GPU process, which causes heap corruption in the same process.

Usage:
    python -m app._asr_worker <json_command>

Input JSON (via argv):
    {"command": "transcribe", "audio_path": "...", "model_key": "...", "language": "...", "device": "..."}

Output JSON (to stdout):
    {"words": [{"start": 0.0, "end": 0.5, "word": "hello"}, ...]}
    or
    {"error": "message"}
"""

import faulthandler
import json
import os
import sys
import tempfile
import warnings

warnings.filterwarnings("ignore")
# A native crash in torch/transformers must print a Python traceback to stderr
# (captured by the parent into asr-worker.log) instead of dying silently.
faulthandler.enable()

# CPU thread cap (the app passes ARIA_AUTO_TIME_THREADS; Auto = min(4, cores)).
# Fewer threads means far less PyTorch/MKL scratch memory on many-core hosts.
_AUTO_TIME_THREADS = int(os.environ.get("ARIA_AUTO_TIME_THREADS", "0") or 0)
if _AUTO_TIME_THREADS <= 0:
    _AUTO_TIME_THREADS = min(4, os.cpu_count() or 1)
os.environ.setdefault("OMP_NUM_THREADS", str(_AUTO_TIME_THREADS))
os.environ.setdefault("MKL_NUM_THREADS", str(_AUTO_TIME_THREADS))
os.environ.setdefault("OPENBLAS_NUM_THREADS", str(_AUTO_TIME_THREADS))


def _apply_threads(torch_mod):
    try:
        torch_mod.set_num_threads(_AUTO_TIME_THREADS)
    except Exception:
        pass


def _empty_cache(torch_mod, device):
    try:
        if device == "xpu":
            torch_mod.xpu.empty_cache()
        elif device != "cpu":
            torch_mod.cuda.empty_cache()
    except Exception:
        pass


def _iso_to_lang_name(code):
    """Convert ISO 639-1 code to English language name."""
    ISO_MAP = {
        "en": "English", "zh": "Chinese", "ja": "Japanese", "ko": "Korean",
        "fr": "French", "de": "German", "es": "Spanish", "pt": "Portuguese",
        "it": "Italian", "ru": "Russian", "ar": "Arabic", "hi": "Hindi",
        "th": "Thai", "vi": "Vietnamese", "tr": "Turkish", "pl": "Polish",
        "nl": "Dutch", "sv": "Swedish", "da": "Danish", "fi": "Finnish",
        "cs": "Czech", "el": "Greek", "hu": "Hungarian", "ro": "Romanian",
        "id": "Indonesian", "ms": "Malay", "fil": "Filipino", "yue": "Cantonese",
        "fa": "Persian", "mk": "Macedonian",
    }
    return ISO_MAP.get(code)


def _mirror(repo, mirror):
    """Rewrite a HF repo to the configured mirror owner, if any."""
    if mirror and "/" in repo:
        return f"{mirror}/{repo.split('/', 1)[1]}"
    return repo


def _resolve_repo(repo, mirror):
    """Prefer the frozen mirror repo when it exists; otherwise the original.

    This is the freeze layer: upstream repos can be updated or removed, but the
    mirror under the app owner keeps working. If the mirror is missing, we fall
    back to upstream so the app still runs before the freeze uploads are done.
    """
    if not mirror or "/" not in repo:
        return repo
    alt = f"{mirror}/{repo.split('/', 1)[1]}"
    try:
        from huggingface_hub import HfApi
        if HfApi().repo_exists(alt, repo_type="model"):
            return alt
    except Exception:
        pass
    return repo


def _transcribe_parakeet(audio_path, model_key, language, device, mirror="",
                         repo="", model_path=""):
    """Transcribe using Parakeet (NeMo)."""
    ASR_MODELS = {
        "parakeet_0.6B": {
            "repo": "nvidia/parakeet-tdt-0.6b-v3",
            "label": "Parakeet 0.6B",
        },
        "parakeet_1.1B": {
            "repo": "nvidia/parakeet-tdt-1.1b",
            "label": "Parakeet 1.1B",
        },
    }
    info = ASR_MODELS[model_key]

    import torch
    _apply_threads(torch)
    import nemo.collections.asr as nemo_asr
    import soundfile as sf

    # ROCm workaround: disable cuDNN (V4 proven approach)
    is_rocm = hasattr(torch.version, "hip") and torch.version.hip
    if is_rocm:
        torch.backends.cudnn.enabled = False

    if model_path:
        # Local override: use the .nemo file directly (or find it in a dir).
        local = model_path
        if os.path.isdir(local):
            for root, _, files in os.walk(local):
                for f in files:
                    if f.lower().endswith(".nemo"):
                        local = os.path.join(root, f)
                        break
                if local.endswith(".nemo"):
                    break
        model = nemo_asr.models.ASRModel.from_pretrained(local)
    else:
        model = nemo_asr.models.ASRModel.from_pretrained(_resolve_repo(repo or info["repo"], mirror))

    dtype = torch.bfloat16 if device != "cpu" else torch.float32
    if device == "cpu":
        model = model.to(torch.float32)
    elif is_rocm:
        model = model.to(torch.float32)
        model = model.to(device)
    else:
        model = model.to(device)
        model = model.to(device)

    try:
        _actual_dev = str(next(model.parameters()).device)
    except Exception:
        _actual_dev = "unknown"
    print(f"[ASR] parakeet device={_actual_dev} dtype={dtype} rocm={is_rocm}")

    # Convert to mono if needed
    file_info = sf.info(audio_path)
    mono_path = audio_path
    if file_info.channels > 1:
        data, sr = sf.read(audio_path)
        mono = data.mean(axis=1) if data.ndim > 1 else data
        fd, mono_path = tempfile.mkstemp(suffix=".wav", prefix="mono_")
        os.close(fd)
        sf.write(mono_path, mono, sr)

    try:
        hypotheses = model.transcribe([mono_path], timestamps=True)
    finally:
        if mono_path != audio_path:
            try:
                os.unlink(mono_path)
            except OSError:
                pass

    words = []
    if hypotheses and hypotheses[0].timestamp:
        word_ts = hypotheses[0].timestamp.get("word", [])
        for stamp in word_ts:
            text = stamp.get("word", "").strip()
            if text:
                words.append({
                    "start": round(float(stamp["start"]), 3),
                    "end": round(float(stamp["end"]), 3),
                    "word": text,
                })
    return words


def _transcribe_qwen3(audio_path, model_key, language, device, mirror="",
                      repo="", model_path=""):
    """Transcribe using Qwen3-ASR."""
    ASR_MODELS = {
        "qwen3_0.6B": {
            "repo": "Qwen/Qwen3-ASR-0.6B",
            "aligner_repo": "Qwen/Qwen3-ForcedAligner-0.6B",
            "label": "Qwen3 0.6B",
        },
        "qwen3_1.7B": {
            "repo": "Qwen/Qwen3-ASR-1.7B",
            "aligner_repo": "Qwen/Qwen3-ForcedAligner-0.6B",
            "label": "Qwen3 1.7B",
        },
    }
    info = ASR_MODELS[model_key]

    import torch
    _apply_threads(torch)
    from qwen_asr import Qwen3ASRModel

    is_rocm = hasattr(torch.version, "hip") and torch.version.hip
    # On ROCm, bfloat16 can silently fall back to slow/CPU kernels and corrupt
    # output (seen: 7.5 min + one garbage segment). Use fp16 there instead.
    use_fp16 = is_rocm and device != "cpu"
    dtype = torch.float16 if use_fp16 else (torch.bfloat16 if device != "cpu" else torch.float32)
    load_path = model_path or _resolve_repo(repo or info["repo"], mirror)
    if model_path and os.path.isfile(model_path):
        load_path = os.path.dirname(model_path)
    model = Qwen3ASRModel.from_pretrained(
        load_path,
        dtype=dtype,
        device_map=device if device != "cpu" else "cpu",
        forced_aligner=_resolve_repo(info["aligner_repo"], mirror),
        forced_aligner_kwargs=dict(
            dtype=dtype,
            device_map=device if device != "cpu" else "cpu",
        ),
    )
    # Safety net: if device_map left the model on CPU, move it explicitly.
    if device != "cpu":
        try:
            if str(next(model.parameters()).device).startswith("cpu"):
                model = model.to(device)
        except Exception:
            pass
    try:
        _actual_dev = str(next(model.parameters()).device)
    except Exception:
        _actual_dev = "unknown"
    print(f"[ASR] qwen3 device={_actual_dev} dtype={dtype} rocm={is_rocm}")

    lang_name = _iso_to_lang_name(language) if language else None
    results = model.transcribe(
        audio=audio_path,
        language=lang_name,
        return_time_stamps=True,
    )

    words = []
    if results and results[0].time_stamps:
        for item in results[0].time_stamps:
            text = item.text.strip()
            if text:
                words.append({
                    "start": round(float(item.start_time), 3),
                    "end": round(float(item.end_time), 3),
                    "word": text,
                })
    return words


_TARGET_SR = 16000


def _resample(audio, sr):
    """Resample to 16 kHz without relying on torchaudio.

    The Transformers ASR pipeline needs torchaudio to resample a dict input
    with a non-16 kHz rate; if that import fails it raises and we'd fall back
    to the whole-file path (the memory hog). Doing it here keeps the chunked
    path working even when torchaudio is missing/broken.
    """
    if sr == _TARGET_SR:
        return audio, sr
    try:
        import librosa
        return librosa.resample(audio, orig_sr=sr, target_sr=_TARGET_SR), _TARGET_SR
    except Exception as e:
        print(f"[ASR] librosa resample failed ({e}); trying scipy", flush=True)
    try:
        from math import gcd
        from scipy.signal import resample_poly
        g = gcd(int(sr), _TARGET_SR)
        out = resample_poly(audio, _TARGET_SR // g, int(sr) // g)
        return out.astype("float32"), _TARGET_SR
    except Exception as e:
        print(f"[ASR] resample failed ({e})", flush=True)
        return None, 0


def _load_audio(path):
    """Decode any audio file to mono float32 at 16 kHz.

    Prefer ffmpeg: it decodes AND resamples in one pass without importing
    librosa/numba/scipy or requiring torchaudio (the ASR pipeline otherwise
    needs torchaudio to resample non-16 kHz arrays, and importing librosa adds
    hundreds of MB to the worker). soundfile+resample is a fallback.
    """
    try:
        import subprocess
        import numpy as np
        r = subprocess.run(
            ["ffmpeg", "-v", "error", "-i", path, "-f", "f32le",
             "-ac", "1", "-ar", str(_TARGET_SR), "-"],
            capture_output=True, timeout=900,
        )
        if r.returncode == 0 and r.stdout:
            return np.frombuffer(r.stdout, dtype="float32"), _TARGET_SR
        print(f"[ASR] ffmpeg decode failed: {r.stderr[-200:]!r}", flush=True)
    except Exception as e:
        print(f"[ASR] ffmpeg decode failed: {e}", flush=True)
    try:
        import soundfile as sf
        audio, sr = sf.read(path, dtype="float32", always_2d=True)
        if audio.ndim > 1:
            audio = audio.mean(axis=1)
        return _resample(audio, int(sr))
    except Exception as e:
        print(f"[ASR] soundfile decode failed ({e})", flush=True)
    return None, 0


def _transcribe_whisper(audio_path, model_key, language, device, mirror="",
                        repo="", model_path=""):
    """Transcribe using Whisper Small (transformers pipeline, word timestamps).
    The lightweight CPU-friendly option for machines without a usable GPU."""
    import torch
    _apply_threads(torch)
    from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor, pipeline

    is_rocm = hasattr(torch.version, "hip") and torch.version.hip
    # fp16 on GPU (bf16 can silently fall back to slow CPU kernels on ROCm),
    # fp32 on CPU.
    if device != "cpu":
        dtype = torch.float16 if is_rocm else torch.float16
    else:
        dtype = torch.float32

    load_path = model_path or _resolve_repo(repo or "openai/whisper-small", mirror)
    if model_path and os.path.isfile(model_path):
        load_path = os.path.dirname(model_path)

    model = AutoModelForSpeechSeq2Seq.from_pretrained(load_path, torch_dtype=dtype)
    processor = AutoProcessor.from_pretrained(load_path)
    if device != "cpu":
        try:
            model = model.to(device)
        except Exception:
            pass

    # Batching helps GPU throughput but multiplies peak memory on CPU; a
    # 10 GB VM can OOM the whole session at batch 8. Use one chunk at a time
    # on CPU (slower but stable).
    batch_size = 1 if device == "cpu" else 8
    # XPU needs the device name (not an int) so the pipeline moves tensors to
    # torch.xpu; CUDA uses the integer device index.
    pipe_device = -1 if device == "cpu" else (device if device == "xpu" else 0)
    pipe = pipeline(
        "automatic-speech-recognition",
        model=model,
        tokenizer=processor.tokenizer,
        feature_extractor=processor.feature_extractor,
        chunk_length_s=30,
        batch_size=batch_size,
        return_timestamps="word",
        device=pipe_device,
    )

    gen_kwargs = {}
    if language:
        gen_kwargs["language"] = language

    try:
        _actual_dev = str(next(model.parameters()).device)
    except Exception:
        _actual_dev = "unknown"
    print(f"[ASR] whisper device={_actual_dev} dtype={dtype} rocm={is_rocm}")

    # Chunked path: process the audio in bounded blocks so peak memory stays
    # under the user's cap even for long files. The pipeline accepts
    # {"array", "sampling_rate"} and resamples internally.
    chunk_s = float(os.environ.get("ARIA_AUTO_TIME_CHUNK_S", "0") or 0)
    if chunk_s > 0:
        try:
            audio, sr = _load_audio(audio_path)
            if audio is None:
                raise RuntimeError("could not decode audio")
            print(f"[ASR] chunked path: chunk={chunk_s:g}s "
                  f"audio={len(audio) / max(1, sr):.1f}s sr={sr} "
                  f"threads={_AUTO_TIME_THREADS}", flush=True)
            step = max(1, int(chunk_s * sr))
            overlap = int(min(2.0, chunk_s * 0.25) * sr)
            words = []
            total = len(audio)
            for start in range(0, total, step):
                keep_end = min(start + step, total)
                proc_end = min(start + step + overlap, total)
                seg = audio[start:proc_end]
                if len(seg) < sr * 0.1:  # ignore a tiny tail
                    continue
                res = pipe({"array": seg, "sampling_rate": int(sr)},
                           generate_kwargs=gen_kwargs)
                off = start / float(sr)
                keep_until = keep_end / float(sr)
                for chunk in (res.get("chunks") or []):
                    text = (chunk.get("text") or "").strip()
                    ts = chunk.get("timestamp")
                    if text and ts and len(ts) == 2 and ts[0] is not None:
                        st = off + float(ts[0])
                        # Words in the overlap tail belong to the next block.
                        if st >= keep_until:
                            continue
                        en = off + (float(ts[1]) if ts[1] is not None
                                    else float(ts[0]) + 0.5)
                        words.append({
                            "start": round(st, 3),
                            "end": round(en, 3),
                            "word": text,
                        })
                del seg, res
                _empty_cache(torch, device)
            return words
        except Exception as e:
            print(f"[ASR] chunked path failed ({e}); falling back to whole-file",
                  flush=True)

    result = pipe(audio_path, generate_kwargs=gen_kwargs)

    words = []
    for chunk in (result.get("chunks") or []):
        text = (chunk.get("text") or "").strip()
        ts = chunk.get("timestamp")
        if text and ts and len(ts) == 2 and ts[0] is not None:
            start = float(ts[0])
            end = float(ts[1]) if ts[1] is not None else start + 0.5
            words.append({
                "start": round(start, 3),
                "end": round(end, 3),
                "word": text,
            })
    return words


def _run_transcribe(model_key, audio_path, language, device, mirror="",
                    repo="", model_path=""):
    """Dispatch to the right engine based on the model key."""
    if "qwen3" in model_key:
        return _transcribe_qwen3(audio_path, model_key, language, device, mirror, repo, model_path)
    if "parakeet" in model_key:
        return _transcribe_parakeet(audio_path, model_key, language, device, mirror, repo, model_path)
    if "whisper" in model_key:
        return _transcribe_whisper(audio_path, model_key, language, device, mirror, repo, model_path)
    raise ValueError(f"Unknown model: {model_key}")


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Usage: python -m app._asr_worker '<json>'"}))
        sys.exit(1)

    try:
        cmd = json.loads(sys.argv[1])
    except json.JSONDecodeError as e:
        print(json.dumps({"error": f"Invalid JSON: {e}"}))
        sys.exit(1)

    command = cmd.get("command", "")
    audio_path = cmd["audio_path"]
    model_key = cmd.get("model_key", "parakeet_0.6B")
    language = cmd.get("language")
    device = cmd.get("device", "auto")
    mirror = cmd.get("mirror") or ""
    repo = cmd.get("repo") or ""
    model_path = cmd.get("model_path") or ""

    if device == "auto":
        try:
            import torch
            if torch.cuda.is_available():
                device = "cuda"
            elif getattr(torch, "xpu", None) and torch.xpu.is_available():
                device = "xpu"
            else:
                device = "cpu"
        except ImportError:
            device = "cpu"

    if command == "transcribe":
        import time
        _t0 = time.time()
        try:
            words = _run_transcribe(model_key, audio_path, language, device, mirror, repo, model_path)
        except Exception as e:
            if device != "cpu":
                # GPU transcription failed (broken driver / corrupted GPU state) -
                # fall back to CPU once so Auto-Time still works.
                print(f"[ASR] GPU transcription failed ({e}); retrying on CPU", flush=True)
                words = _run_transcribe(model_key, audio_path, language, "cpu", mirror, repo, model_path)
            else:
                print(json.dumps({"error": str(e)}))
                sys.exit(1)

        print(json.dumps({"words": words, "elapsed_s": round(time.time() - _t0, 1)}))
    else:
        print(json.dumps({"error": f"Unknown command: {command}"}))
        sys.exit(1)


if __name__ == "__main__":
    main()
