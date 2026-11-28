"""GL/WebEngine rendering-mode selection for Aria.

Chromium blocklists software GL/Vulkan renderers, so WebGL context creation
fails on GPU-less machines (VMs, llvmpipe, QXL). The classic "fix" — forcing
`--disable-gpu` — disables GPU work entirely and never gives WebGL.

Aria ships a pure-software Vulkan ICD (SwiftShader) and routes WebEngine's GL
through ANGLE's SwANGLE backend (`--use-angle=swiftshader`), which is the
documented, working software WebGL path:

  "hardware" - no extra flags; Chromium uses the system's real GL driver.
  "software" - route ANGLE through SwiftShader when a bundled/system ICD is
               available, else fall back to Mesa llvmpipe via ANGLE's desktop
               GL backend (`--use-angle=gl`). Either way WebGL works without a
               GPU. Qt Quick is forced to its software backend so Qt's own RHI
               doesn't abort on Wayland without compositor EGL.

Resolution order (first that matches wins):
  1. $ARIA_GL_MODE (set by AppRun after a probe on this host)
  2. Static guess: hardware GL available (Linux DRI render node / GPU) ->
     hardware, else software. The AppRun deep-probe then verifies the real
     WebGL result and overrides via $ARIA_GL_MODE if the guess was wrong.
"""

from __future__ import annotations

import logging
import os
import sys
from pathlib import Path

logger = logging.getLogger(__name__)

# Keep mode names short: used as env var values and stamp file contents.
MODES = ("hardware", "software")

# SwiftShader ships as a Vulkan ICD (json + .so). In the AppImage it is
# bundled next to the launcher; on dev machines fall back to common system
# locations so the software path is testable without a rebuild.
_SWIFTSHADER_ICD_CANDIDATES = (
    Path(sys.executable).resolve().parent / "swiftshader" / "vk_swiftshader_icd.json",
    Path(os.environ.get("APPDIR", "")) / "usr" / "bin" / "swiftshader" / "vk_swiftshader_icd.json",
    Path(__file__).resolve().parent.parent / "packaging" / "swiftshader" / "vk_swiftshader_icd.json",
    Path("/usr/lib/electron/vk_swiftshader_icd.json"),
    Path("/usr/lib/electron42/vk_swiftshader_icd.json"),
)

# Chromium flags for software WebGL. The software path MUST go through ANGLE:
# Chromium 130+ (QtWebEngine 6.10 / Chrome/134) no longer accepts the legacy
# `--use-gl=swiftshader` value and treats it as a FATAL misconfiguration:
#   "--use-gl=swiftshader is not supported with the current configuration."
# which aborts QtWebEngine via qFatal() during QWebEnginePage construction
# (SIGABRT) — the exact crash we hit. The supported software renderer is ANGLE's
# SwiftShader backend ("SwANGLE"): `--use-gl=angle --use-angle=swiftshader`,
# driven by the bundled SwiftShader Vulkan ICD (see apply_gl_mode, which exports
# VK_ICD_FILENAMES/VK_DRIVER_FILES).
#
# `--disable-gpu` IS required (see APPIMAGE_FIX_LOG.md: "Prevents Chromium GPU
# compositing crash with Qt SceneGraph; WebGL still works via ANGLE+SwiftShader").
# Without it Chromium runs the GPU-compositing process, which on Wayland/virtual
# GPUs tries Vulkan and spams "Backend texture is not a Vulkan texture" /
# "dma_buf acquisition failure" while rendering nothing. A regression commit
# removed it; this restores it. `--enable-unsafe-swiftshader` permits the
# software WebGL fallback (gated in modern Chromium). `--ignore-gpu-blocklist`
# stops Chromium from blocklisting the software renderer.
# `--disable-gpu-compositing` (NOT `--disable-gpu`): it moves only the DISPLAY
# compositor to software (so no Vulkan texture-sharing → no
# "Backend texture is not a Vulkan texture" spam), while KEEPING the GPU
# process alive so WebGL still works through ANGLE+SwiftShader. `--disable-gpu`
# was tried and it silences the spam too but also kills the GPU process, so
# WebGL (and the 3D visualizer) dies — which is not acceptable. The AppRun
# candidate ladder keeps a `--disable-gpu` variant as a later fallback.
# `--in-process-gpu` runs the GPU work in the browser process, which sidesteps
# "GpuChannelHost creation failed" / "OffscreenContext Creation failed" on hosts
# where the separate GPU process cannot start (seen on a Kubuntu 22.04 VM).
SWIFTSHADER_CHROMIUM_FLAGS = (
    "--use-gl=angle --use-angle=swiftshader "
    "--enable-unsafe-swiftshader --disable-gpu-compositing --disable-gpu-sandbox "
    "--ignore-gpu-blocklist --in-process-gpu"
)

# Fallback when no SwiftShader ICD is available: Mesa llvmpipe via ANGLE's
# desktop OpenGL backend. Same `--disable-gpu-compositing` requirement.
MESA_CHROMIUM_FLAGS = (
    "--use-gl=angle --enable-unsafe-swiftshader "
    "--disable-gpu-compositing --disable-gpu-sandbox --ignore-gpu-blocklist"
)

# Virtual GPU PCI vendor IDs that never offer usable hardware EGL on Wayland.
# A render node exists for these but the Wayland compositor cannot provide EGL,
# so treating them as "hardware GL" causes a failed probe followed by a crash.
_VIRTUAL_GPU_VENDORS = {
    "0x1af4",  # Red Hat VirtIO
    "0x1b36",  # Red Hat / Qumranet QXL (QEMU virtual display)
    "0x15ad",  # VMware
    "0x1013",  # Cirrus Logic
    "0x1234",  # Bochs/QEMU VGA
    "0x1414",  # Microsoft Hyper-V / WSL
}

# Qt Quick's own RHI aborts on Wayland without compositor EGL before Chromium
# even starts; its software backend avoids that and is harmless elsewhere.
SOFTWARE_QT_QUICK_BACKEND = "software"

# Set by apply_gl_mode when the GLX format fix is needed. apply_glx_format_fix
# checks this to decide whether QSurfaceFormat needs patching.
_glx_format_fix = False


def swiftshader_icd() -> Path | None:
    """Absolute path to a usable SwiftShader Vulkan ICD json, or None."""
    for cand in _SWIFTSHADER_ICD_CANDIDATES:
        if cand.is_file():
            return cand
    return None


def _read_pci_vendor(card_name: str) -> str | None:
    """Read the PCI vendor ID from sysfs for a DRM card, or None.

    The sysfs path is /sys/class/drm/card<N>/device/vendor, not
    /dev/dri/card<N>/device/vendor (the latter is a device node, not a dir).
    """
    vendor_file = Path("/sys/class/drm") / card_name / "device" / "vendor"
    try:
        return vendor_file.read_text().strip()
    except (OSError, ValueError):
        return None


def _is_virtual_gpu() -> bool:
    """True when the primary DRM card is a virtual/paravirtual GPU."""
    try:
        sys_drm = Path("/sys/class/drm")
        if not sys_drm.is_dir():
            return False
        for card_dir in sorted(sys_drm.glob("card[0-9]*")):
            if not card_dir.is_dir():
                continue
            vendor = _read_pci_vendor(card_dir.name)
            if vendor and vendor in _VIRTUAL_GPU_VENDORS:
                return True
    except OSError:
        pass
    return False


def has_hardware_gl() -> bool:
    """Heuristic: is a real (non-software) GL driver likely present?

    Linux: a DRI render node (/dev/dri/renderD*) means Mesa has a hardware
    driver to use — unless the GPU is virtual (VirtIO, VMware, QXL, etc.),
    in which case the Wayland compositor typically cannot provide EGL and
    the hardware path will fail. Non-Linux (Windows/macOS) always have a
    GL stack.
    """
    if sys.platform != "linux":
        return True
    try:
        dri = Path("/dev/dri")
        if dri.is_dir() and any(dri.glob("renderD*")):
            if _is_virtual_gpu():
                logger.info("[gl-mode] render node present but GPU is virtual")
                return False
            return True
        # NVIDIA proprietary exposes no renderD node but has its own stack.
        if Path("/dev/nvidiactl").exists():
            return True
    except OSError:
        pass
    return False


def resolve_gl_mode() -> str:
    """Pick the rendering mode: explicit override, then static guess."""
    override = os.environ.get("ARIA_GL_MODE", "").strip().lower()
    if override in MODES:
        logger.info("[gl-mode] using explicit ARIA_GL_MODE=%s", override)
        return override
    mode = "hardware" if has_hardware_gl() else "software"
    logger.info("[gl-mode] static guess -> %s (hardware GL %s)",
                mode, "present" if mode == "hardware" else "absent")
    return mode


def _on_wayland() -> bool:
    """True when the session is a Wayland compositor."""
    return os.environ.get("XDG_SESSION_TYPE", "").strip().lower() == "wayland"


def apply_gl_mode(mode: str) -> None:
    """Set the env vars for the requested mode. Must run before QApplication.

    "hardware" leaves Chromium/Qt completely alone (the system driver is the
    best choice). On Wayland WITH a real GPU, QT_RHI_BACKEND=opengl is set to
    prevent Qt 6.9+ from picking Vulkan (which breaks on compositors that
    don't expose Vulkan textures). This is intentionally NOT set on GPU-less /
    virtual-GPU hosts, where forcing OpenGL via the bundled system libs breaks
    WebGL. "software" forces Qt Quick to its software backend and routes
    Chromium's WebGL through SwiftShader (--use-angle=swiftshader) when a
    bundled/system ICD is available, else Mesa llvmpipe (--use-angle=gl).
    """
    if mode != "software":
        # Real GPU. On Wayland, Chromium's WebEngine otherwise picks Vulkan for
        # GPU compositing; KWin doesn't expose Vulkan textures through dmabuf,
        # causing "VULKAN: Backend texture is not a Vulkan texture" / blank GUI.
        # Fix (APPIMAGE_FIX_LOG.md 2026-08-22): force Qt's RHI to OpenGL AND
        # Chromium's GPU process to EGL. Not applied on GPU-less / virtual-GPU
        # hosts (they use software mode).
        if _on_wayland() and has_hardware_gl():
            os.environ.setdefault("QT_RHI_BACKEND", "opengl")
            # ARIA_HARDWARE_FLAGS overrides the Chromium GL flags for hardware
            # mode. DEFAULT IS EMPTY: leave Chromium on its own default GL path
            # (ANGLE over GL). Forcing `--use-gl=egl` (the old default, added to
            # silence Wayland Vulkan spam) switches Chromium to the raw
            # native-EGL path, which fails to create a WebGL2 context on some
            # drivers (Fedora + AMD Cezanne, and the RX 6800 machine too):
            #   glFramebufferTexture2D GL_INVALID_OPERATION -> "Could not create
            #   a WebGL2 context". THREE (r0.185) requires WebGL2, so the
            #   visualizer dies. The Vulkan-compositing spam is cosmetic; a
            #   working visualizer matters more, so we don't force --use-gl.
            hw = os.environ.get("ARIA_HARDWARE_FLAGS")
            if hw is None:
                hw = ""
            hw = hw.strip()
            if hw:
                _cf = os.environ.get("QTWEBENGINE_CHROMIUM_FLAGS", "").strip()
                os.environ["QTWEBENGINE_CHROMIUM_FLAGS"] = f"{_cf} {hw}".strip()
            print(f"[gl-mode] mode=hardware hw_flags='{hw}'", flush=True)
        backend = os.environ.get("QT_RHI_BACKEND", "(system default)")
        print(f"[gl-mode] mode={mode} (hardware GL present or explicit override); "
              f"QT_RHI_BACKEND={backend}", flush=True)
        return

    # Software (GPU-less / virtual GPU). Qt Quick uses its software SceneGraph,
    # and the flags below include --disable-gpu so Chromium's GPU-compositing
    # process (which would try Vulkan and spam "Backend texture is not a Vulkan
    # texture" / "dma_buf acquisition failure") never runs. WebGL still works
    # via ANGLE+SwiftShader.
    os.environ.setdefault("QT_QUICK_BACKEND", SOFTWARE_QT_QUICK_BACKEND)
    # Qt WebEngine's ANGLE compositing requires shared GL contexts before
    # QApplication is constructed (documented prerequisite).
    try:
        from PyQt6.QtCore import QCoreApplication, Qt
        QCoreApplication.setAttribute(Qt.AA_ShareOpenGLContexts, True)
    except Exception:
        pass

    base = os.environ.get("QTWEBENGINE_CHROMIUM_FLAGS", "").strip()

    # ARIA_SOFTWARE_FLAGS overrides the software flag set, so an alternate
    # renderer can be tried after a Chromium/Qt update without a rebuild.
    override = os.environ.get("ARIA_SOFTWARE_FLAGS", "").strip()

    icd = swiftshader_icd()
    if icd:
        # SwANGLE: ANGLE's SwiftShader backend (`--use-gl=angle
        # --use-angle=swiftshader`), driven by the bundled SwiftShader Vulkan
        # ICD (VK_ICD_FILENAMES). --disable-gpu is in the flag set.
        os.environ["VK_ICD_FILENAMES"] = str(icd)
        os.environ["VK_DRIVER_FILES"] = str(icd)
        flags = override or SWIFTSHADER_CHROMIUM_FLAGS
        os.environ["QTWEBENGINE_CHROMIUM_FLAGS"] = f"{base} {flags}".strip()
        print(f"[gl-mode] mode=software → SwiftShader (SwANGLE) ICD={icd}", flush=True)
    else:
        # Mesa llvmpipe via ANGLE desktop GL (same --disable-gpu requirement).
        flags = override or MESA_CHROMIUM_FLAGS
        os.environ["QTWEBENGINE_CHROMIUM_FLAGS"] = f"{base} {flags}".strip()
        print("[gl-mode] mode=software → Mesa llvmpipe (ANGLE desktop GL)",
              flush=True)
        # Signal apply_glx_format_fix that the DoubleBuffer patch is needed.
        global _glx_format_fix
        _glx_format_fix = True

    if _on_wayland():
        # On Wayland the platform plugin needs an xcb escape hatch so Qt's own
        # RHI can initialize via XWayland instead of failing on compositor EGL.
        os.environ.setdefault("QT_QPA_PLATFORM", "xcb")


# --- GLX FBConfig fix (Qt's GLX plugin needs DoubleBuffer) ---

_glx_format_fix = False

def apply_glx_format_fix() -> None:
    """Patch QSurfaceFormat for the GLX/llvmpipe fallback path.

    Must be called after PyQt6 is importable but before QApplication is
    constructed. Mesa llvmpipe does not expose configs with SingleBuffer +
    swapInterval=1; calling this sets DoubleBuffer which is universally
    available and prevents the "Could not initialize GLX" crash.
    """
    if not _glx_format_fix:
        return
    try:
        from PyQt6.QtGui import QSurfaceFormat
        fmt = QSurfaceFormat()
        fmt.setSwapBehavior(QSurfaceFormat.SwapBehavior.DoubleBuffer)
        QSurfaceFormat.setDefaultFormat(fmt)
        actual = QSurfaceFormat.defaultFormat().swapBehavior()
        print(f"[gl-mode] format fix: DoubleBuffer set, verified={actual}", flush=True)
    except Exception as exc:
        msg = str(exc)
        print(f"[gl-mode] format fix FAILED: {exc}", flush=True)
        if "cannot open shared object file" in msg:
            lib = msg.split(":")[0].strip() if ":" in msg else msg
            print(f"[gl-mode] HINT: {lib} not found — PyQt6 links against system libraries that may be missing.", flush=True)
