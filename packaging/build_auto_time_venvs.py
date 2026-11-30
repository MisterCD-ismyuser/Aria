#!/usr/bin/env python3
"""Build the frozen Auto-Time runtime tarballs for Hugging Face.

Run this on the SAME base as the AppImage (Ubuntu 24.04, Python 3.12,
glibc 2.39) so the artifacts match the bundled interpreter.

For each GPU variant it:
  1. creates a clean venv,
  2. installs torch/torchaudio/torchvision from the matching PyTorch index,
  3. installs the app's Auto-Time dependency set (extracted from app/web_bridge.py so
     it can never drift from what the app's pip fallback installs),
  4. re-asserts the correct torch variant and drops orphaned CUDA packages,
  5. verifies the imports,
  6. packs site-packages as .tar.zst and records sha256/size.

Writes dist-at/manifest.json describing every artifact.

Usage:
    python3 packaging/build_auto_time_venvs.py                 # all variants
    python3 packaging/build_auto_time_venvs.py cpu rocm        # subset
"""

from __future__ import annotations

import ast
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORK = ROOT / "build-at"
OUT = ROOT / "dist-at"

# variant -> PyTorch wheel index. No torch version is pinned: we FREEZE the
# resolved environment, so whatever the index serves today is captured once.
VARIANTS = {
    "cpu":     {"index": "https://download.pytorch.org/whl/cpu"},
    "cuda12":  {"index": "https://download.pytorch.org/whl/cu126"},
    "cuda128": {"index": "https://download.pytorch.org/whl/cu128"},
    "rocm":    {"index": "https://download.pytorch.org/whl/rocm7.0"},
    # Intel GPU (Arc / Xe / integrated). Experimental; opt-in only.
    "xpu":     {"index": "https://download.pytorch.org/whl/xpu"},
}

# Pin the torch triplet for every variant. torch >= 2.11 switched to the
# `cuda-toolkit` meta-package, whose pinned nvidia-* hashes currently do NOT
# match the files served by pypi.nvidia.com ("THESE PACKAGES DO NOT MATCH THE
# HASHES FROM THE REQUIREMENTS FILE"). 2.10.0 is the newest build that still
# declares the nvidia-* deps directly, and it exists on cpu/cu126/cu128/rocm7.0.
# Pinning here is fine: the artifact is FROZEN, so the app never resolves torch
# at install time.
# Per-variant torch triplet. XPU only exists from 2.11; the others stay on
# 2.10 (the newest build that declares nvidia-* deps directly, avoiding the
# cuda-toolkit hash mess). The artifact is frozen, so the app never resolves
# torch at install time.
_TORCH_TRIPLETS = {
    "default": ("2.10.0", "2.10.0", "0.25.0"),
    "xpu":     ("2.11.0", "2.11.0", "0.26.0"),
}


def _torch_specs(name: str) -> list[str]:
    t = _TORCH_TRIPLETS.get(name, _TORCH_TRIPLETS["default"])
    return [f"torch=={t[0]}", f"torchaudio=={t[1]}", f"torchvision=={t[2]}"]

# Bump when the artifacts change so filenames never collide (HF keeps history).
RUNTIME_VERSION = os.environ.get("ARIA_AT_VERSION", "1")

PY_ABI = f"cp{sys.version_info.major}{sys.version_info.minor}"
GLIBC_FLOOR = "2.39"

# Orphaned CUDA packages pip may pull from PyPI for non-CUDA variants.
CUDA_ORPHANS = [
    "triton",
    "nvidia-cublas", "nvidia-cuda-cupti", "nvidia-cuda-nvrtc",
    "nvidia-cuda-runtime", "nvidia-cudnn-cu13", "nvidia-cufft",
    "nvidia-cufile", "nvidia-curand", "nvidia-cusolver",
    "nvidia-cusparse", "nvidia-cusparselt-cu13", "nvidia-nccl-cu13",
    "nvidia-nvjitlink", "nvidia-nvshmem-cu13", "nvidia-nvtx",
]


def log(msg: str) -> None:
    print(f"[build-at] {msg}", flush=True)


def run(cmd: list[str], *, check: bool = True) -> subprocess.CompletedProcess:
    log("$ " + " ".join(cmd))
    r = subprocess.run(cmd, text=True)
    if check and r.returncode != 0:
        raise SystemExit(f"command failed ({r.returncode}): {' '.join(cmd)}")
    return r


def load_dep_lists() -> dict:
    """Extract the app's Auto-Time dependency lists from app/web_bridge.py.

    Parsed with ast so we never import web_bridge (it pulls in PyQt6).
    """
    tree = ast.parse((ROOT / "app" / "web_bridge.py").read_text())
    want = {"_AUTO_TIME_DEPS", "_NO_DEPS_DEPS", "_NEMO_RUNTIME_DEPS", "_QWEN_RUNTIME_DEPS"}
    out: dict = {}
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Name) and t.id in want:
                    out[t.id] = ast.literal_eval(node.value)
    missing = want - set(out)
    if missing:
        raise SystemExit(f"could not find dependency lists in web_bridge.py: {missing}")
    return out


def _pip(py: str, *args: str, check: bool = True):
    return run([py, "-m", "pip", "install", "--no-cache-dir", *args], check=check)


def _torch_runtime_specs(py: str) -> list[str]:
    """Runtime deps declared by the installed torch trio, minus the trio.

    Read from the installed metadata (no torch import needed). We install these
    from PyPI explicitly because PyTorch's wheel index links `nvidia-*` to
    pypi.nvidia.com, which now serves RE-UPLOADED wheels whose hashes no longer
    match the canonical ones torch declares:
        "THESE PACKAGES DO NOT MATCH THE HASHES ... nvidia-nccl-cu12==2.27.5"
    PyPI (files.pythonhosted.org) still has the canonical files.
    """
    code = (
        "import importlib.metadata as m, json\n"
        "out=[]\n"
        "for p in ('torch','torchaudio','torchvision'):\n"
        "    try: out += list(m.requires(p) or [])\n"
        "    except Exception: pass\n"
        "print(json.dumps(out))\n"
    )
    r = subprocess.run([py, "-c", code], capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"cannot read torch metadata: {r.stderr.strip()[-300:]}")
    reqs = json.loads(r.stdout.strip().splitlines()[-1])
    specs, seen = [], set()
    for req in reqs:
        base, _, marker = req.partition(";")
        if "extra" in marker:
            continue
        spec = base.strip()
        if " @ " in spec:  # direct URL -> keep just the name/version part
            spec = spec.split(" @ ", 1)[0].strip()
        m = re.match(r"([A-Za-z0-9_.-]+)", spec)
        pkg = m.group(1).lower() if m else ""
        if pkg in ("torch", "torchaudio", "torchvision"):
            continue
        if spec and spec.lower() not in seen:
            seen.add(spec.lower())
            specs.append(spec)
    return specs


def build_variant(name: str, cfg: dict, deps: dict) -> dict:
    log(f"=== building variant '{name}' ===")
    venv = WORK / f"venv-{name}"
    py = str(venv / "bin" / "python")
    if os.environ.get("ARIA_AT_REUSE") == "1" and Path(py).exists():
        log(f"reusing existing venv ({py}); skipping install")
        verify(py, name)
        return pack(venv, name)

    if venv.exists():
        shutil.rmtree(venv, ignore_errors=True)
    if venv.exists():
        raise SystemExit(
            f"cannot remove {venv} (owned by another user).\n"
            f"  Run once: sudo rm -rf '{WORK}'")
    venv.parent.mkdir(parents=True, exist_ok=True)
    run([sys.executable, "-m", "venv", str(venv)])
    index = cfg["index"]
    specs = _torch_specs(name)

    _pip(py, "--upgrade", "pip", "wheel", "setuptools")
    # 1) pinned torch from the variant index, WITHOUT dependency resolution.
    #    PyTorch's index links nvidia-* to pypi.nvidia.com, whose re-uploaded
    #    wheels no longer match the canonical hashes torch declares. We resolve
    #    torch's own runtime deps ourselves from PyPI (canonical files).
    _pip(py, "--no-deps", "--index-url", index, *specs)
    dep_specs = _torch_runtime_specs(py)
    triton_specs = [s for s in dep_specs if re.match(r"(?i)^(pytorch-)?triton", s)]
    pypi_specs = [s for s in dep_specs if s not in triton_specs]
    log(f"installing {len(pypi_specs)} torch deps from PyPI (canonical hashes)")
    if pypi_specs:
        _pip(py, "--index-url", "https://pypi.org/simple", *pypi_specs)
    if triton_specs:
        # triton/triton-rocm: PyPI only has some builds (e.g. triton-rocm 3.6.0
        # exists solely on PyTorch's index). Try PyPI, then the variant index.
        r = _pip(py, "--index-url", "https://pypi.org/simple",
                 *triton_specs, check=False)
        if r.returncode != 0:
            log("triton not on PyPI at that version; using the PyTorch index")
            _pip(py, "--index-url", index, *triton_specs)
    # torchvision/torchaudio pull numpy/pillow; be explicit.
    _pip(py, "--index-url", "https://pypi.org/simple", "numpy", "pillow")
    # 2) Auto-Time deps from PyPI.
    _pip(py, *deps["_AUTO_TIME_DEPS"])
    # 3) packages that must be installed --no-deps.
    for pkg in deps["_NO_DEPS_DEPS"]:
        _pip(py, "--no-deps", pkg)
    _pip(py, *deps["_NEMO_RUNTIME_DEPS"])
    _pip(py, "transformers>=4.54,<5")
    if deps.get("_QWEN_RUNTIME_DEPS"):
        _pip(py, *deps["_QWEN_RUNTIME_DEPS"])
    # 4) fix-ups the app applies after resolution.
    _pip(py, "beartype>=0.20")
    _pip(py, "numpy>=2.0")
    _pip(py, "protobuf>=6.0")
    _pip(py, "ml_dtypes>=0.5.4")
    # 5) re-assert torch (step 2 may have pulled a PyPI CUDA build over it).
    _pip(py, "--force-reinstall", "--no-deps", "--index-url", index,
         *specs)
    # 6) drop orphaned CUDA packages on non-CUDA variants.
    if name != "cuda128" and "cu" not in name:
        run([py, "-m", "pip", "uninstall", "-y", *CUDA_ORPHANS], check=False)

    verify(py, name)
    return pack(venv, name)


def verify(py: str, name: str) -> None:
    log(f"verifying '{name}' imports...")
    code = (
        "import torch, torchaudio, torchvision;"
        "print('torch', torch.__version__, 'cuda', torch.cuda.is_available(),"
        " 'xpu', bool(getattr(torch,'xpu',None) and torch.xpu.is_available()),"
        " 'hip', getattr(torch.version,'hip',None),"
        " 'archs', torch.cuda.get_arch_list())"
    )
    run([py, "-c", code])
    # The Auto-Time backends must import too.
    run([py, "-c", "import demucs, nemo, qwen_asr, audio_separator, transformers"])


def _torch_version(venv: Path) -> str | None:
    sp = venv / f"lib/python{sys.version_info.major}.{sys.version_info.minor}/site-packages"
    for d in sp.glob("torch-*.dist-info"):
        return d.name[len("torch-"):-len(".dist-info")]
    return None


def pack(venv: Path, name: str) -> dict:
    sp = venv / f"lib/python{sys.version_info.major}.{sys.version_info.minor}/site-packages"
    if not sp.is_dir():
        raise SystemExit(f"site-packages missing for {name}: {sp}")
    OUT.mkdir(parents=True, exist_ok=True)
    fname = f"aria-at-{name}-r{RUNTIME_VERSION}.tar.zst"
    out = OUT / fname
    log(f"packing {out.name} ...")
    # tar -> zstd. --zstd may be unavailable; use the zstd binary directly.
    # Quote paths: the project dir may contain spaces ("Aria V0.9.0").
    cmd = (f"tar -C {shlex.quote(str(sp))} -cf - . | "
           f"zstd -T0 -3 -f -o {shlex.quote(str(out))}")
    r = subprocess.run(["bash", "-c", cmd], text=True)
    if r.returncode != 0 or not out.is_file():
        raise SystemExit(f"packing failed for {name} (is zstd installed?)")

    sha = hashlib.sha256()
    with open(out, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            sha.update(chunk)
    entry = {
        "file": fname,
        "sha256": sha.hexdigest(),
        "size": out.stat().st_size,
        "torch_version": _torch_version(venv),
    }
    log(f"  -> {entry['size']/1e9:.2f} GB  torch={entry['torch_version']}")
    return entry


def main() -> None:
    deps = load_dep_lists()
    wanted = sys.argv[1:] or list(VARIANTS)
    bad = [v for v in wanted if v not in VARIANTS]
    if bad:
        raise SystemExit(f"unknown variant(s): {bad}. known: {list(VARIANTS)}")

    manifest_path = OUT / "manifest.json"
    manifest = {"manifest_version": 1, "runtime_version": RUNTIME_VERSION,
                "python_abi": PY_ABI, "glibc_floor": GLIBC_FLOOR, "variants": {}}
    if manifest_path.exists():
        try:
            manifest.update(json.loads(manifest_path.read_text()))
            manifest["variants"] = manifest.get("variants", {})
        except Exception:
            pass
    manifest["manifest_version"] = 1
    manifest["runtime_version"] = RUNTIME_VERSION
    manifest["python_abi"] = PY_ABI
    manifest["glibc_floor"] = GLIBC_FLOOR

    for name in wanted:
        manifest["variants"][name] = build_variant(name, VARIANTS[name], deps)

    OUT.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    log(f"wrote {manifest_path}")
    log("If artifact sizes changed, update RUNTIME_SIZES in app/auto_time_runtime.py "
        "so the first-run setup screen shows the real download size.")
    log("Next: create the HF repo and upload dist-at/ contents:")
    log("  hf upload MisterCD/aria-at-runtime dist-at . --repo-type model")


if __name__ == "__main__":
    main()
