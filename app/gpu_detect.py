"""GPU detection without importing torch. Works at first-launch before any ML packages."""

import os
import re
import subprocess
import sys
import platform
import logging

logger = logging.getLogger(__name__)

# PCI vendor IDs
NVIDIA_VENDOR = "10de"
AMD_VENDOR = "1002"

# AMD GPU arch → ROCm version mapping
# ROCm version must be installed on the system (check /opt/rocm*)
# These map to --index-url values for pip install of torch+rocm wheels
AMD_ROCM_MAP = [
    # (pattern_in_name, rocm_version)
    (r"Navi 4[0-9]",  "rocm7.0"),   # RX 9000 series
    (r"Navi 3[0-9]",  "rocm7.0"),   # RX 7000 series
    (r"Navi 2[0-9]",  "rocm7.0"),   # RX 6000 series
    (r"Navi 1[0-9]",  "rocm5.7"),   # RX 5000 series
]

# Detect the installed ROCm version from /opt/rocm*
def _detect_installed_rocm():
    """Check what ROCm version is installed on the system."""
    try:
        result = subprocess.run(
            ["ls", "-d", "/opt/rocm-*"],
            capture_output=True, text=True, timeout=5
        )
        versions = []
        for line in result.stdout.strip().split("\n"):
            m = re.search(r"rocm-(\d+\.\d+)", line)
            if m:
                versions.append(m.group(1))
        if versions:
            # Return the newest version
            versions.sort(key=lambda v: [int(x) for x in v.split(".")])
            return versions[-1]
    except Exception:
        pass
    return None


def _detect_nvidia_cuda():
    """Detect NVIDIA GPU and CUDA version via nvidia-smi."""
    try:
        result = subprocess.run(
            ["nvidia-smi", "--query-gpu=name,memory.total,driver_version",
             "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=10
        )
        if result.returncode != 0:
            return None
        lines = result.stdout.strip().split("\n")
        if not lines or not lines[0]:
            return None
        parts = lines[0].split(", ")
        name = parts[0].strip()
        vram = int(parts[1].strip()) if len(parts) > 1 else 0
        driver = parts[2].strip() if len(parts) > 2 else ""

        # Get CUDA version from nvidia-smi
        result2 = subprocess.run(
            ["nvidia-smi"], capture_output=True, text=True, timeout=10
        )
        cuda_match = re.search(r"CUDA Version:\s+(\d+)\.(\d+)", result2.stdout)
        cuda_major = int(cuda_match.group(1)) if cuda_match else 12
        cuda_minor = int(cuda_match.group(2)) if cuda_match else 0

        # Map CUDA version to PyTorch wheel
        if cuda_major >= 12:
            torch_variant = "cu128" if cuda_minor >= 8 else "cu124"
        elif cuda_major >= 11:
            torch_variant = "cu118"
        else:
            torch_variant = "cu118"

        return {
            "vendor": "nvidia",
            "name": name,
            "vram_mb": vram,
            "driver": driver,
            "cuda_version": f"{cuda_major}.{cuda_minor}",
            "torch_variant": torch_variant,
            "index_url": f"https://download.pytorch.org/whl/{torch_variant}",
            "compute_cap": nvidia_compute_cap(name),
        }
    except FileNotFoundError:
        return None
    except Exception as e:
        logger.debug("nvidia-smi detection failed: %s", e)
        return None


def _detect_amd_linux():
    """Detect AMD GPU on Linux via lspci."""
    try:
        result = subprocess.run(
            ["lspci", "-nn", "-d", f"{AMD_VENDOR}:*"],
            capture_output=True, text=True, timeout=10
        )
        if result.returncode != 0 or not result.stdout.strip():
            return None

        # Find discrete GPU (not integrated) — only VGA/display controllers (class 03xx)
        lines = result.stdout.strip().split("\n")
        candidates = []
        for line in lines:
            # Skip non-display devices (audio controllers, USB, etc.)
            if "VGA compatible controller" not in line and "3D controller" not in line:
                continue
            name_match = re.search(r"\[AMD/ATI\]\s+(.+?)(?:\s+\[|$)", line)
            if not name_match:
                continue
            name = name_match.group(1).strip()
            addr = line.split()[0]
            igpu = any(kw in name.lower() for kw in
                       ["raphael", "renoir", "cezanne", "barcelo",
                        "green sardine", "van gogh", "phoenix",
                        "rembrandt", "mendocino", "raven", "picasso",
                        "strix", "hawk point", "dragon range",
                        "radeon 6", "radeon 7", "radeon 8",
                        "radeon graphics", "radeon vega"])
            candidates.append((name, addr, igpu))

        if not candidates:
            return None

        # A machine can expose both an APU iGPU and a discrete card. Always
        # prefer the discrete one; only iGPU-only systems go to the CPU path.
        discrete = [c for c in candidates if not c[2]]
        gpu_name, gpu_addr, is_igpu = (discrete[0] if discrete else candidates[0])

        # iGPUs are CPU-only. ROCm on Vega/gfx90c (and other APUs) is not
        # reliable enough to expose, so don't send them down the ROCm path.
        if is_igpu:
            return {
                "vendor": "amd",
                "name": gpu_name,
                "vram_mb": 0,
                "is_igpu": True,
                "is_vega_apu": any(kw in gpu_name.lower() for kw in
                                   ["cezanne", "renoir", "barcelo",
                                    "green sardine", "mendocino"]),
                "torch_variant": "cpu",
                "index_url": "https://download.pytorch.org/whl/cpu",
            }

        # Map GPU name to ROCm version
        rocm_version = None
        for pattern, version in AMD_ROCM_MAP:
            if re.search(pattern, gpu_name, re.IGNORECASE):
                rocm_version = version
                break

        if not rocm_version:
            # Default to a reasonable version for unknown AMD GPUs
            rocm_version = "rocm6.2"

        # Check if this ROCm version is actually installed
        installed_rocm = _detect_installed_rocm()
        if installed_rocm and installed_rocm != rocm_version.replace("rocm", ""):
            # Use the installed version if available
            rocm_version = f"rocm{installed_rocm}"

        # Try to get VRAM from /sys
        vram_mb = 0
        try:
            # Look for VRAM in lspci verbose output (handles both MiB and G formats)
            result2 = subprocess.run(
                ["lspci", "-v", "-s", gpu_addr],
                capture_output=True, text=True, timeout=10
            )
            # Match "size=16384 MiB" or "size=16G"
            vram_match = re.search(r"Memory at .+?size=(\d+)(MiB|G)", result2.stdout)
            if vram_match:
                amount = int(vram_match.group(1))
                unit = vram_match.group(2)
                if unit == "G":
                    vram_mb = amount * 1024
                else:
                    vram_mb = amount
        except Exception:
            pass

        return {
            "vendor": "amd",
            "name": gpu_name,
            "vram_mb": vram_mb,
            "is_igpu": is_igpu,
            "is_vega_apu": False,
            "torch_variant": rocm_version,
            "index_url": f"https://download.pytorch.org/whl/{rocm_version}",
            "installed_rocm": installed_rocm,
        }
    except FileNotFoundError:
        return None
    except Exception as e:
        logger.debug("AMD detection failed: %s", e)
        return None


INTEL_VENDOR = "8086"


def _detect_intel_linux():
    """Detect an Intel GPU (integrated or Arc).

    Auto-Time currently runs Intel GPUs on CPU (the bundled runtimes have no
    XPU/IPEX backend). Detected so the UI can label it clearly and a future
    XPU artifact can hook in here.
    """
    try:
        result = subprocess.run(
            ["lspci", "-nn", "-d", f"{INTEL_VENDOR}:*"],
            capture_output=True, text=True, timeout=10,
        )
        if result.returncode != 0 or not result.stdout.strip():
            return None
        for line in result.stdout.strip().split("\n"):
            if "VGA compatible controller" not in line and "3D controller" not in line:
                continue
            name = line.split("]: ", 1)[-1] if "]: " in line else line
            name = re.split(r"\s*\[", name, 1)[0].strip()
            if not name:
                continue
            return {
                "vendor": "intel",
                "name": name,
                "vram_mb": 0,
                "is_igpu": True,
                "is_vega_apu": False,
                "torch_variant": "cpu",
                "index_url": "https://download.pytorch.org/whl/cpu",
            }
    except FileNotFoundError:
        return None
    except Exception as e:
        logger.debug("Intel detection failed: %s", e)
    return None


# NVIDIA compute-capability (sm) → which Auto-Time runtime artifact carries
# kernels for the card. PyTorch's CUDA wheels ship a FIXED arch list per CUDA
# build (verified from pytorch/.ci/manywheel/build_cuda.sh):
#   cu126: sm_50..sm_90   (Maxwell → Hopper)   → GTX 10-series .. RTX 40-series
#   cu128: sm_75..sm_120  (Turing  → Blackwell) → RTX 20-series .. RTX 50-series
# cu128 dropped sm_50-sm_70, so Pascal (GTX 10-series, sm_61) MUST use cu126.
# We pick the artifact from the CARD's compute capability, not the driver's
# CUDA version: a Pascal card on a brand-new driver still needs cu126.
_BLACKWELL_CC = 10.0


def nvidia_compute_cap(gpu_name: str = "") -> float | None:
    """Best-effort NVIDIA compute capability (e.g. 8.6), or None if unknown.

    Prefers `nvidia-smi --query-gpu=compute_cap` (driver >= 510). Falls back to
    a marketing-name → generation map for drivers that lack that field.
    """
    try:
        r = subprocess.run(
            ["nvidia-smi", "--query-gpu=compute_cap", "--format=csv,noheader"],
            capture_output=True, text=True, timeout=10,
        )
        if r.returncode == 0:
            first = (r.stdout or "").strip().split("\n")[0].strip()
            if first:
                return float(first)
    except Exception:
        pass
    return _compute_cap_from_name(gpu_name)


def _compute_cap_from_name(name: str) -> float | None:
    """Map an NVIDIA marketing name to a representative compute capability."""
    n = (name or "").lower()
    checks = [
        (r"rtx\s*50\d0", 12.0),   # Blackwell (consumer)
        (r"rtx\s*40\d0", 8.9),    # Ada
        (r"rtx\s*30\d0", 8.6),    # Ampere (consumer)
        (r"rtx\s*20\d0", 7.5),    # Turing
        (r"gtx\s*16\d0", 7.5),    # Turing (GTX 16)
        (r"gtx\s*10\d0", 6.1),    # Pascal (GTX 10)
        (r"titan\s*v\b|v100", 7.0),   # Volta
        (r"gtx\s*(9\d0|7\d0)", 5.2),  # Maxwell
        (r"titan\s*x\b|titan\s*xp", 6.1),  # Pascal
        (r"a100", 8.0),
        (r"h100", 9.0),
        (r"b100|b200", 10.0),
    ]
    for pattern, cc in checks:
        if re.search(pattern, n):
            return cc
    return None


def runtime_variant(gpu_info: dict) -> str:
    """Map a detected GPU to its Auto-Time runtime artifact name.

    Artifacts are the prebuilt site-packages trees hosted on Hugging Face (see
    app/auto_time_runtime.py): "cpu", "cuda12", "cuda128", "rocm".
    """
    vendor = (gpu_info or {}).get("vendor")
    if vendor == "amd":
        # One self-contained ROCm 7 artifact; separation is CPU-bound on AMD
        # iGPUs (see AutoTimeBackend.sep_device), transcription remains GPU.
        if (gpu_info or {}).get("torch_variant") == "cpu":
            return "cpu"
        return "rocm"
    if vendor == "nvidia":
        cc = gpu_info.get("compute_cap")
        if cc is None:
            cc = nvidia_compute_cap(gpu_info.get("name", ""))
        # cu126 covers Maxwell..Hopper/Ada; only Blackwell needs cu128.
        if cc is not None and cc >= _BLACKWELL_CC:
            return "cuda128"
        return "cuda12"
    if vendor == "intel":
        return "cpu"
    return "cpu"


def detect_gpu():
    """
    Detect GPU hardware without importing torch.
    Returns dict with vendor, name, torch_variant, index_url.
    """
    system = platform.system()

    # Try NVIDIA first (works on Linux and Windows)
    nvidia = _detect_nvidia_cuda()
    if nvidia:
        logger.info("Detected NVIDIA GPU: %s (CUDA %s)", nvidia["name"], nvidia["cuda_version"])
        return nvidia

    # Try AMD on Linux
    if system == "Linux":
        amd = _detect_amd_linux()
        if amd:
            logger.info("Detected AMD GPU: %s (%s)", amd["name"], amd["torch_variant"])
            return amd

        intel = _detect_intel_linux()
        if intel:
            logger.info("Detected Intel GPU: %s (CPU mode)", intel["name"])
            return intel

    # No GPU found
    logger.info("No supported GPU detected, defaulting to CPU")
    return {
        "vendor": "none",
        "name": "CPU only",
        "vram_mb": 0,
        "torch_variant": "cpu",
        "index_url": "https://download.pytorch.org/whl/cpu",
    }


# torch / torchaudio / torchvision versions that EXIST on each PyTorch index.
# PyTorch ships each ROCm/CUDA build against specific releases, so the pinned
# triplet differs per index: torch 2.6.0's ROCm build lives on rocm6.1, NOT on
# rocm6.2/rocm7.0 — a single torch==2.6.0 pin is unsatisfiable there ("No
# matching distribution found for torch==2.6.0"). Pinning per index keeps the
# installer reproducible (no re-resolving / re-downloading multi-GB wheels on
# reruns) while remaining installable on every index.
_TORCH_TRIPLETS = {
    "cpu":     ("2.6.0",  "2.6.0",  "0.21.0"),
    "cu118":   ("2.6.0",  "2.6.0",  "0.21.0"),
    "cu124":   ("2.6.0",  "2.6.0",  "0.21.0"),
    "cu126":   ("2.6.0",  "2.6.0",  "0.21.0"),
    "cu128":   ("2.8.0",  "2.8.0",  "0.23.0"),
    "rocm6.1": ("2.6.0",  "2.6.0",  "0.21.0"),
    "rocm6.2": ("2.5.1",  "2.5.1",  "0.20.1"),
    "rocm6.3": ("2.8.0",  "2.8.0",  "0.23.0"),
    "rocm6.4": ("2.8.0",  "2.8.0",  "0.23.0"),
    "rocm7.0": ("2.10.0", "2.10.0", "0.25.0"),
    "xpu": ("2.11.0", "2.11.0", "0.26.0"),
}


def torch_pkgs_for(variant: str) -> list:
    """The pinned [torch, torchaudio, torchvision] triplet for an index variant."""
    t = _TORCH_TRIPLETS.get(variant, _TORCH_TRIPLETS["cpu"])
    return [f"torch=={t[0]}", f"torchaudio=={t[1]}", f"torchvision=={t[2]}"]


def get_torch_install_args(variant_info):
    """Get the pip install command for the detected GPU (fallback path).

    Returns {packages, index_url}. The torch triplet is pinned per index (see
    _TORCH_TRIPLETS) so an accidental rerun short-circuits to "already
    satisfied" instead of re-downloading multi-GB wheels.

    ROCm torch wheels are SELF-CONTAINED: they bundle the ROCm runtime in
    torch/lib (libamdhip64, librocblas, libhsa-runtime64, ...), so a system
    ROCm install is NOT required. We therefore never downgrade a detected AMD
    GPU to CPU torch.
    """
    variant = variant_info["torch_variant"]
    index_url = variant_info.get("index_url")

    if variant.startswith("cu"):
        return {
            "packages": torch_pkgs_for(variant),
            "index_url": index_url or f"https://download.pytorch.org/whl/{variant}",
        }
    if variant.startswith("rocm"):
        return {
            "packages": torch_pkgs_for(variant),
            "index_url": index_url or f"https://download.pytorch.org/whl/{variant}",
        }
    if variant == "xpu":
        return {
            "packages": torch_pkgs_for("xpu"),
            "index_url": index_url or "https://download.pytorch.org/whl/xpu",
        }
    return {
        "packages": torch_pkgs_for("cpu"),
        "index_url": "https://download.pytorch.org/whl/cpu",
    }
