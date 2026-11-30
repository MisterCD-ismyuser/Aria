"""Standalone vocal separation worker — runs in a subprocess to isolate
GPU operations (demucs/roformer) from QtWebEngine's GPU process.

terminate() on a thread corrupts ROCm state permanently, but terminate()
on a subprocess cleanly kills the process + its GPU context.

Usage:
    python -m app._sep_worker <json_command>

Input JSON (via argv):
    {"command": "separate", "audio_path": "...", "separator_type": "demucs"|"roformer",
     "demucs_model": "...", "device": "auto"|"cuda"|"cpu", "output_dir": "..."}

Output JSON (to stdout):
    {"vocals_path": "/tmp/vocals_xxx.wav"}
    or
    {"error": "message"}
"""

import faulthandler
import json
import os
import sys
import tempfile
import warnings
from pathlib import Path

warnings.filterwarnings("ignore")
# Print a Python traceback on a native crash (captured into sep-worker.log).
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


def _detect_device():
    try:
        import torch
        if torch.cuda.is_available():
            return "cuda"
    except ImportError:
        pass
    return "cpu"


def _separate_demucs(audio_path, demucs_model, device, output_dir,
                     demucs_repo="", demucs_hf=""):
    """Separate vocals using Demucs.

    demucs_hf: override HF name (e.g. "yourname/htdemucs_ft").
    demucs_repo: local directory to load from (get_model(name, repo=dir))."""
    import torch
    _apply_threads(torch)
    import soundfile as sf
    from demucs.pretrained import get_model
    from demucs.audio import AudioFile
    from demucs.apply import apply_model

    if device == "cuda" and not torch.cuda.is_available():
        device = "cpu"
    if device == "xpu":
        # Demucs on XPU is experimental; keep separation reliable on CPU and
        # let Whisper use the XPU.
        print("[sep] Separation on XPU is experimental; running separation on CPU", flush=True)
        device = "cpu"

    print(f"[sep] Loading Demucs model: {demucs_model} ({device})...", flush=True)
    if demucs_hf:
        model = get_model(demucs_hf)
    elif demucs_repo:
        model = get_model(demucs_model, repo=Path(demucs_repo))
    else:
        model = get_model(demucs_model)
    model.to(device)
    model.eval()

    print(f"[sep] Processing: {audio_path}", flush=True)
    wav, sr = AudioFile(audio_path).read(
        streams=0, samplerate=model.samplerate, channels=model.audio_channels
    )
    wav = wav.to(device)

    if wav.dim() == 1:
        wav = wav.unsqueeze(0)
    if wav.shape[0] == 1:
        wav = wav.repeat(2, 1)

    chunk_s = float(os.environ.get("ARIA_AUTO_TIME_CHUNK_S", "0") or 0)
    total = wav.shape[-1]
    if chunk_s > 0 and total > chunk_s * model.samplerate:
        # Process in bounded blocks so the model's activations/output don't
        # scale with the whole track. Only the vocals stem is kept per block.
        step = int(chunk_s * model.samplerate)
        overlap = int(min(1.0, chunk_s * 0.1) * model.samplerate)
        parts = []
        nblocks = (total + step - 1) // step
        for i, start in enumerate(range(0, total, step), 1):
            keep_end = min(start + step, total)
            proc_end = min(start + step + overlap, total)
            seg = wav[:, start:proc_end]
            print(f"[sep] block {i}/{nblocks} "
                  f"({start / model.samplerate:.0f}s)", flush=True)
            with torch.no_grad():
                srcs = apply_model(model, seg[None], device=device,
                                   shifts=1, overlap=0.25)[0]
            v = dict(zip(model.sources, srcs))["vocals"].cpu()
            # Discard the overlap tail (the next block re-processes it with
            # left-context), keeping the block boundary clean-ish.
            if proc_end < total:
                v = v[..., :max(1, keep_end - start)]
            parts.append(v)
            del seg, srcs, v
            if device != "cpu":
                try:
                    torch.cuda.empty_cache()
                except Exception:
                    pass
        vocals = torch.cat(parts, dim=-1)
        del parts
    else:
        with torch.no_grad():
            sources = apply_model(model, wav[None], device=device, shifts=1, overlap=0.25)[0]
        vocals = dict(zip(model.sources, sources))["vocals"]

    vocals_path = os.path.join(output_dir, "vocals_demucs.wav")
    sf.write(vocals_path, vocals.cpu().T.numpy(), model.samplerate)
    print(f"[sep] Demucs vocals saved: {vocals_path}", flush=True)
    return vocals_path


def _separate_roformer(audio_path, device, output_dir, roformer_file=""):
    """Separate vocals using BS-RoFormer via audio-separator."""
    import torch
    _apply_threads(torch)
    from audio_separator.separator import Separator

    ROFORMER_MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"
    # Must match auto_time_backend.SEPARATOR_MODEL_DIR — persistent, not /tmp.
    # (~640MB checkpoint.) Self-contained (no `app` import): this script runs
    # under the standalone Auto-Time-venv python which has no Aria package on path.
    SEPARATOR_MODEL_DIR = os.path.join(
        os.environ.get("XDG_CACHE_HOME", os.path.join(os.path.expanduser("~"), ".cache")),
        "Aria", "audio-separator",
    )

    if device == "cuda" and not torch.cuda.is_available():
        device = "cpu"

    # An override may point the checkpoint at a local file — make sure it sits
    # where audio-separator looks before loading.
    if roformer_file:
        import shutil
        os.makedirs(SEPARATOR_MODEL_DIR, exist_ok=True)
        target = os.path.join(SEPARATOR_MODEL_DIR, ROFORMER_MODEL)
        if os.path.abspath(target) != os.path.abspath(roformer_file) and not os.path.isfile(target):
            shutil.copyfile(roformer_file, target)

    print(f"[sep] Loading BS-RoFormer ({device})...", flush=True)
    separator = Separator(model_file_dir=SEPARATOR_MODEL_DIR, output_dir=output_dir, output_format="WAV")
    separator.load_model(model_filename=ROFORMER_MODEL)

    # Force correct device
    target = torch.device("cuda" if device == "cuda" else "cpu")
    separator.torch_device = target

    # Patch get_stem_output_path to use output_dir
    model = separator.model_instance
    _orig_get_stem = model.get_stem_output_path
    _out_dir = separator.output_dir
    def _patched_get_stem(stem_name, custom_output_names):
        path = _orig_get_stem(stem_name, custom_output_names)
        if not os.path.isabs(path):
            path = os.path.join(_out_dir, path)
        return path
    model.get_stem_output_path = _patched_get_stem

    print(f"[sep] Processing: {audio_path}", flush=True)
    output_files = separator.separate(audio_path)

    vocals_path = None
    for f in output_files:
        f_abs = os.path.abspath(f)
        if "Vocals" in f or "vocals" in f:
            vocals_path = f_abs
            break

    if vocals_path is None and output_files:
        vocals_path = os.path.abspath(output_files[0])

    if vocals_path is None:
        raise RuntimeError("Roformer separation produced no output files")

    if not os.path.isfile(vocals_path):
        raise RuntimeError(f"Vocals file not found: {vocals_path}")

    # Move to output_dir if not already there
    final_path = os.path.join(output_dir, "vocals_roformer.wav")
    if os.path.abspath(vocals_path) != os.path.abspath(final_path):
        import shutil
        shutil.copy2(vocals_path, final_path)

    # Clean up separator output files
    for f in output_files:
        f_abs = os.path.abspath(f)
        if os.path.isfile(f_abs):
            try:
                os.remove(f_abs)
            except OSError:
                pass

    print(f"[sep] Roformer vocals saved: {final_path}", flush=True)
    return final_path


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Usage: python -m app._sep_worker '<json>'"}))
        sys.exit(1)

    try:
        cmd = json.loads(sys.argv[1])
    except json.JSONDecodeError as e:
        print(json.dumps({"error": f"Invalid JSON: {e}"}))
        sys.exit(1)

    command = cmd.get("command", "")
    if command != "separate":
        print(json.dumps({"error": f"Unknown command: {command}"}))
        sys.exit(1)

    audio_path = cmd["audio_path"]
    separator_type = cmd.get("separator_type", "demucs")
    demucs_model = cmd.get("demucs_model", "htdemucs_ft")
    demucs_repo = cmd.get("demucs_repo", "")
    demucs_hf = cmd.get("demucs_hf", "")
    roformer_file = cmd.get("roformer_file", "")
    device = cmd.get("device", "auto")
    output_dir = cmd.get("output_dir", tempfile.gettempdir())

    os.makedirs(output_dir, exist_ok=True)

    if device == "auto":
        device = _detect_device()

    try:
        if separator_type == "roformer":
            vocals_path = _separate_roformer(audio_path, device, output_dir, roformer_file)
        else:
            vocals_path = _separate_demucs(audio_path, demucs_model, device, output_dir,
                                           demucs_repo, demucs_hf)

        print(json.dumps({"vocals_path": vocals_path}))
    except Exception as e:
        print(json.dumps({"error": str(e)}))
        sys.exit(1)


if __name__ == "__main__":
    main()
