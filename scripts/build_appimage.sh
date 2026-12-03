#!/bin/bash
# Build Aria Desktop as an AppImage for Linux.
#
# Builds the CORE app (Python + audio libs) via PyInstaller, then assembles
# an AppDir with linuxdeploy, bundling mpv and a standalone Python (used to
# create the on-demand Auto-Time venv). The Qt runtime is a HYBRID:
#   - a PINNED PyQt6 wheel set is bundled INSIDE the AppImage (usr/lib/
#     qt-runtime) as the self-contained default — no first-run download; and
#   - the launcher can still install a newer PyQt6 on demand (into
#     ~/.local/share/Aria/qt-runtime) if a kernel/driver update ever breaks the
#     bundled one, then prefers that.
# So it works offline like a Flatpak, and self-heals like the old on-demand
# flow. The Auto-Time stack still installs on demand (~/.local/share/Aria/auto-time-venv).
# The launcher (packaging/AppRun -> usr/bin/Aria) picks the runtime, probes it
# with `Aria --check-qt`, and launches; see packaging/AppRun for the logic.
# The GPU/DRM/glib base is NEVER bundled — the host provides it, so a kernel
# update can never desync a stale bundled graphics stack (the 2026 bundled-Qt
# breakage).
#
# Portability:
#   - The BUILD interpreter is a self-contained CPython 3.12 from
#     python-build-standalone (glibc 2.17 floor), so the frozen libpython
#     runs on ~all distros from 2016+.
#   - A post-assembly glibc check scans EVERY ELF file in the AppDir and fails
#     the build if any requires newer glibc than GLIBC_FLOOR (default 2.39).
#   - The build base is Ubuntu/Kubuntu 24.04 LTS (glibc 2.39). This sets the
#     AppImage's MINIMUM glibc, i.e. it runs on 24.04 and newer. 22.04 is no
#     longer targeted (a 2027 release: 24.04 is the dominant desktop LTS).
#
# Build machine requirements:
#   - nodejs 20.19+ or 22.12+ / npm (Vite 8 requirement)
#   - mpv on PATH                   (bundled into the AppImage)
#   - binutils (objdump/readelf)    (Ubuntu: apt install binutils)
#   - wget / curl / tar / internet
#   - No system Python needed (deadsnakes dropped Ubuntu 20.04 support).
#
# One-time setup on Ubuntu/Debian:  sudo bash scripts/setup_build_env.sh
# (Installs binutils/mpv/curl/node etc. — system packages are intentionally
#  not installed by this build script itself.)
#
# Usage:
#   ./scripts/build_appimage.sh
#   GLIBC_FLOOR=2.43 ./scripts/build_appimage.sh   # local-only test build on a newer box
#
# Overridable env vars:
#   PYTHON            - build interpreter (default: the downloaded standalone)
#   PYTHON_STANDALONE_URL - tarball URL for python-build-standalone
#   BUILD_DIR         - scratch dir (default: build/appimage)
#   GLIBC_FLOOR       - fail if any bundled ELF needs newer glibc (default 2.39)
#   QT_BUNDLE_VERSION - bundled PyQt6-WebEngine version (default 6.10.0)
#   APPIMAGE_MKSQ_PROC- mksquashfs thread cap (default 2; lower = cooler/quieter VM)
#   APPIMAGE_COMP     - AppImage compression: gzip (default, fastest) or xz
#   ARIA_BUILD_NICED  - 'off' disables the low-priority (nice/ionice) re-exec
set -euo pipefail

# Create world-writable files so the build can run from either side of a
# shared folder (host + VM users have different uids). Without this, files
# created by one user are 644 and the other user can't clean/rewrite them on
# the next build. Single-user machines: harmless. Remove if you don't build
# through a shared folder.
umask 000

SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
SCRIPT_DIR="$(cd "$SELF_DIR/.." && pwd)"
cd "$SCRIPT_DIR"

# ── Stay responsive (important on a modest VM) ───────────────────────
# Re-run the ENTIRE build at low CPU/IO priority. PyInstaller, node and
# especially appimagetool's mksquashfs otherwise saturate every core; on a
# small VM the desktop then appears to freeze (and users force-shutdown mid-
# build). Re-exec once, inheriting args. Override with ARIA_BUILD_NICED=off.
if [ "${ARIA_BUILD_NICED:-1}" != "off" ] && [ -z "${ARIA_BUILD_IS_NICED:-}" ]; then
    export ARIA_BUILD_IS_NICED=1
    _SELF="$SELF_DIR/$(basename -- "$0")"
    if command -v ionice >/dev/null 2>&1; then
        exec nice -n 10 ionice -c 2 bash "$_SELF" "$@"
    else
        exec nice -n 10 bash "$_SELF" "$@"
    fi
fi

# ── Purge stale bytecode caches ──────────────────────────────────────
# PyInstaller imports the app modules during Analysis and reuses any
# existing __pycache__/*.pyc instead of recompiling from source. When this
# folder is shared with a build VM whose clock is AHEAD of the editing host's,
# a .pyc written during an earlier (old-source) build keeps a future-dated
# mtime that stays newer than the edited .py — so the build silently bundles
# STALE code ("build ignores my edits"). Deleting every __pycache__ here
# forces a clean recompile from the current .py source on every build.
# Also drop the PyInstaller work/dist trees (belt-and-suspenders; --noconfirm
# removes them too, but doing it explicitly guarantees no cached analysis).
echo "[0/6] Purging stale __pycache__ caches..."
find "$SCRIPT_DIR" -name '__pycache__' -type d -prune -exec rm -rf {} + 2>/dev/null || true

# ── Config ────────────────────────────────────────────────────────────
BUILD_DIR="${BUILD_DIR:-build/appimage}"
# Drop any cached PyInstaller analysis/work trees so a prior (stale-source)
# build can never be reused. --noconfirm also removes these, but being
# explicit here guarantees it regardless of how pyinstaller is invoked.
rm -rf "$BUILD_DIR/pyinstaller/work" "$BUILD_DIR/pyinstaller/dist" 2>/dev/null || true
VENV_DIR="$BUILD_DIR/build_venv"
PYI_DIST="$BUILD_DIR/pyinstaller/dist"
PYI_WORK="$BUILD_DIR/pyinstaller/work"
PYSTANDALONE_DIR="$BUILD_DIR/python-standalone"
APPDIR="$BUILD_DIR/AppDir"
APPIMAGE_NAME="Aria-x86_64.AppImage"
GLIBC_FLOOR="${GLIBC_FLOOR:-2.39}"
# Pinned PyQt6-WebEngine version bundled INSIDE the AppImage (self-contained
# default). The launcher can still fetch a newer one on demand if this proves
# incompatible with a host after an update (see packaging/AppRun).
QT_BUNDLE_VERSION="${QT_BUNDLE_VERSION:-6.10.0}"

# ── Single source of truth for the version ───────────────────────────
# app/__init__.py __version__ is the ONLY place to change Aria's version. The
# Qt app version (main.py), the About page (via the bridge) and package.json
# all derive from it; sync package.json here so they can never drift.
APP_VERSION="$(sed -n 's/^__version__[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$SCRIPT_DIR/app/__init__.py" | head -1)"
if [ -n "$APP_VERSION" ] && ! grep -q "\"version\": \"$APP_VERSION\"" "$SCRIPT_DIR/package.json" 2>/dev/null; then
    sed -i "s/\"version\": \"[^\"]*\"/\"version\": \"$APP_VERSION\"/" "$SCRIPT_DIR/package.json"
    echo "  Synced package.json version -> $APP_VERSION"
fi

# python-build-standalone (CPython 3.12, install_only STRIPPED, glibc 2.17 floor).
# The stripped variant removes debug symbols (libpython ~205MB -> ~12MB), which
# matters because that libpython ships twice: frozen in the bundle and as the
# on-demand Auto-Time venv base.
PYTHON_STANDALONE_URL="${PYTHON_STANDALONE_URL:-https://github.com/astral-sh/python-build-standalone/releases/download/20260807/cpython-3.12.13%2B20260807-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz}"

echo "=== Aria AppImage Build ==="
echo "Version:       ${APP_VERSION:-(unknown)}"
echo "Build dir:     $BUILD_DIR"
echo "glibc floor:   $GLIBC_FLOOR"
echo "Qt:            bundled PyQt6-WebEngine==$QT_BUNDLE_VERSION (+ on-demand fallback)"
echo ""

# ── Prerequisite check ──────────────────────────────────────────────
# PyInstaller needs objdump; the glibc guard needs readelf (both binutils).
# mpv/ffmpeg/ffprobe are bundled into the AppImage so it's self-contained.
for tool in node npm mpv ffmpeg ffprobe wget curl tar objdump readelf sha256sum; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        echo "ERROR: missing required tool: $tool" >&2
        echo "  On Ubuntu/Debian install: sudo apt install -y binutils mpv ffmpeg curl wget" >&2
        echo "  plus Node.js 20.19+ or 22.12+ (https://nodesource.com) for npm." >&2
        exit 1
    fi
done
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22 || (a===22 && b>=12) || (a===20 && b>=19) ? 0 : 1)' >/dev/null 2>&1; then
    echo "ERROR: Vite 8 requires Node.js 20.19+ or 22.12+ (found $(node --version 2>/dev/null || echo missing))." >&2
    echo "  Install a supported Node.js, e.g. https://deb.nodesource.com/setup_22.x" >&2
    exit 1
fi
echo "  All prerequisites present."

# ── Resource preflight ───────────────────────────────────────────────
# Bundling Qt makes this build heavy. On a small VM (or a nearly-full disk) the
# big steps can stall for a long time; warn loudly so a slow step is not
# mistaken for a hang and force-shut-down.
_free_ram_mb=$(awk '/MemAvailable/{printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || true); _free_ram_mb=${_free_ram_mb:-0}
_root_avail_gb=$(df -Pk / 2>/dev/null | awk 'NR==2{printf "%d", $4/1048576}' || true); _root_avail_gb=${_root_avail_gb:-0}
_tmp_dir="${TMPDIR:-/tmp}"
_tmp_avail_gb=$(df -Pk "$_tmp_dir" 2>/dev/null | awk 'NR==2{printf "%d", $4/1048576}' || true); _tmp_avail_gb=${_tmp_avail_gb:-0}
echo "  Resources: ~${_free_ram_mb} MB RAM, ~${_root_avail_gb} GB free on /, ~${_tmp_avail_gb} GB in $_tmp_dir"
if [ "${_free_ram_mb:-0}" -lt 2500 ]; then
    echo "  WARNING: low available RAM (<2.5 GB). Bundling Qt + compressing the" >&2
    echo "           AppImage may stall the VM. Give the VM more RAM if you can." >&2
fi
if [ "${_root_avail_gb:-0}" -lt 4 ] || [ "${_tmp_avail_gb:-0}" -lt 3 ]; then
    echo "  WARNING: low free disk; free space (e.g. 'sudo apt clean', clear" >&2
    echo "           ~/.cache/pip, old build dirs) before building." >&2
fi

mkdir -p "$BUILD_DIR"

# ── 1. Standalone build python ───────────────────────────────────────
echo "[1/6] Preparing standalone Python (build interpreter + Auto-Time venv base)..."
if [ ! -d "$PYSTANDALONE_DIR/bin" ]; then
    mkdir -p "$PYSTANDALONE_DIR"
    echo "  Downloading python-build-standalone..."
    curl -L --fail -o "$BUILD_DIR/python-standalone.tar.gz" "$PYTHON_STANDALONE_URL"
    tar -xzf "$BUILD_DIR/python-standalone.tar.gz" -C "$PYSTANDALONE_DIR" --strip-components=1
    # Strip Tcl/Tk + idlelib: linuxdeploy chokes on the bundled tcl9 libs, and
    # neither the build nor the Auto-Time venv flow ever needs Tk.
    rm -rf "$PYSTANDALONE_DIR"/lib/tcl8* "$PYSTANDALONE_DIR"/lib/tk8* \
        "$PYSTANDALONE_DIR"/lib/tcl9* "$PYSTANDALONE_DIR"/lib/itcl* \
        "$PYSTANDALONE_DIR"/lib/python3.12/lib-dynload/_tkinter* \
        "$PYSTANDALONE_DIR"/lib/python3.12/tkinter \
        "$PYSTANDALONE_DIR"/lib/python3.12/idlelib \
        "$PYSTANDALONE_DIR"/lib/python3.12/turtledemo \
        "$PYSTANDALONE_DIR"/lib/python3.12/turtle \
        "$PYSTANDALONE_DIR"/lib/python3.12/test
fi

BUILD_PY="${PYTHON:-$PYSTANDALONE_DIR/bin/python3}"
# Absolute form: the Qt-bundling step runs inside a subshell that `cd`s into
# the build dir, where the relative $BUILD_PY would resolve wrong.
case "$BUILD_PY" in
    /*) BUILD_PY_ABS="$BUILD_PY" ;;
    *)  BUILD_PY_ABS="$SCRIPT_DIR/$BUILD_PY" ;;
esac
echo "  Build interpreter: $BUILD_PY"
"$BUILD_PY" --version

# ── 2. Frontend ──────────────────────────────────────────────────────
echo "[2/6] Building frontend..."
if [ ! -d node_modules ]; then
    echo "  Installing npm dependencies..."
    npm install
fi
# Remove a stale dist/ up front. vite empties it itself, but if a previous
# build ran from the other side of a shared folder WITHOUT umask 000, its
# leftover files can't be unlinked by this build's user. Under umask 000 (set
# above) dist is always world-writable, so rm works from either side.
rm -rf dist

# Purge the Vite/Rollup transform cache. Vite caches processed modules under
# node_modules/.vite* and silently REUSES them on the next build. When this
# folder is shared with a build VM, a cache written during an earlier build
# (possibly from a different code state, or by the other user) can produce a
# bundle that mixes stale CSS/JS hashes -- the classic "theme colors fine but
# page layouts/scrollbars wrong" symptom. Removing it forces a fully clean
# bundle on every build.
echo "  Purging Vite cache..."
rm -rf node_modules/.vite node_modules/.vite-temp

npm run build

# Post-build integrity gate: every asset referenced by dist/index.html must
# actually exist in dist/assets/. A stale/incomplete build would otherwise
# ship an index.html pointing at phantom hashed filenames (missing CSS/JS),
# which renders as a partially-broken app. Fail loudly here instead of
# shipping a broken bundle.
MISSING_ASSETS=$(
    grep -oE '(href|src)="/assets/[^"]+"' dist/index.html \
    | sed -E 's/^(href|src)="\/assets\///; s/"$//' \
    | sort -u \
    | while read -r a; do [ -f "dist/assets/$a" ] || echo "$a"; done
)
if [ -n "$MISSING_ASSETS" ]; then
    echo "ERROR: dist/index.html references assets missing from dist/assets/:" >&2
    echo "$MISSING_ASSETS" | sed 's/^/  - /' >&2
    exit 1
fi
echo "  Integrity check OK: all referenced assets present in dist/assets/"
# Belt-and-suspenders: even if someone ran `vite build` directly (bypassing the
# umask 000 in the npm build script), force dist world-writable so the other
# side of the shared folder can clean it on the next build.
chmod -R a+rwX dist

# ── 3. Core-only build venv ──────────────────────────────────────────
echo "[3/6] Creating core build venv..."
rm -rf "$VENV_DIR"
"$BUILD_PY" -m venv "$VENV_DIR"
source "$VENV_DIR/bin/activate"
python -m pip install --upgrade pip wheel setuptools
echo "  Installing core dependencies (no Auto-Time deps, no Qt)..."
python -m pip install pyinstaller
# Pin numpy/soundfile to the versions the Auto-Time stack is verified against.
# Unpinned, pip pulls the newest numpy (2.5.x) whose wheel can segfault on
# older CPUs during pip's import-verify step.
python -m pip install jeepney ddgs "soundfile==0.14.0" "numpy==2.4.6" pyyaml
# zstandard unpacks the prebuilt Auto-Time runtime tarballs (.tar.zst) in
# app/auto_time_runtime.py — bundled here so no system zstd/tar is required.
python -m pip install zstandard
# Ebook/PDF conversion (book reader). These are imported lazily, so they must
# also be listed in aria.spec hiddenimports.
python -m pip install "PyMuPDF>=1.23.0" "Pillow>=9.0.0" "mammoth>=1.6.0" "PyPDF2>=3.0.0"

# ── 4. PyInstaller ───────────────────────────────────────────────────
echo "[4/6] Building with PyInstaller..."
rm -rf "$PYI_DIST" "$PYI_WORK"
pyinstaller aria.spec \
    --distpath "$PYI_DIST" \
    --workpath "$PYI_WORK" \
    --noconfirm

if [ ! -f "$PYI_DIST/Aria/Aria" ]; then
    echo "ERROR: PyInstaller output not found at $PYI_DIST/Aria/Aria" >&2
    exit 1
fi

# PyInstaller excludes PyQt6/Qt from the frozen app (see aria.spec); the Qt
# runtime is bundled SEPARATELY into usr/lib/qt-runtime below, after
# linuxdeploy, so there is nothing Qt-related to strip here.
deactivate

# ── 5. Assemble AppDir ───────────────────────────────────────────────
echo "[5/6] Assembling AppDir..."
rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/bin"

# PyInstaller bundle (binary + _internal with all core libs)
cp -a "$PYI_DIST/Aria/." "$APPDIR/usr/bin/"

# The launcher becomes the real entry point (usr/bin/Aria, per Exec= in the
# desktop file): it picks the Qt runtime (bundled or on-demand), probes it,
# and starts the app. The frozen app binary is renamed to Aria-core.
mv "$APPDIR/usr/bin/Aria" "$APPDIR/usr/bin/Aria-core"
cp "$SCRIPT_DIR/packaging/AppRun" "$APPDIR/usr/bin/Aria"
cp "$SCRIPT_DIR/packaging/qt_install.py" "$APPDIR/usr/bin/qt_install.py"
chmod +x "$APPDIR/usr/bin/Aria" "$APPDIR/usr/bin/Aria-core" "$APPDIR/usr/bin/qt_install.py"

# Top-level AppRun as a REAL file, not a symlink to usr/bin/Aria. A symlink
# forces the launcher to discover its own path with readlink/dirname — host
# coreutils that a bundled-library shadowing bug can break. This wrapper
# locates the launcher with pure bash and execs it.
cat > "$APPDIR/AppRun" <<'APPRUN_EOF'
#!/bin/bash
# Aria AppImage entry point. Resolve our own directory with bash builtins only
# (no readlink/dirname), then hand off to the real launcher in usr/bin.
self="${BASH_SOURCE[0]:-$0}"
case "$self" in
    */*) d="${self%/*}" ;;
    *)   d="." ;;
esac
DIR="$(cd -P "$d" && pwd)"
exec "$DIR/usr/bin/Aria" "$@"
APPRUN_EOF
chmod +x "$APPDIR/AppRun"

# mpv for playback + ffmpeg/ffprobe for metadata/covers. All resolved from
# PATH on the BUILD machine and bundled, so the AppImage is self-contained
# (resolve_bin looks in $APPDIR/usr/bin). linuxdeploy bundles their .so deps.
for tool in mpv ffmpeg ffprobe; do
    if command -v "$tool" >/dev/null 2>&1; then
        cp "$(command -v "$tool")" "$APPDIR/usr/bin/$tool"
    else
        echo "WARNING: $tool not found on PATH; features needing it will degrade" >&2
    fi
done

# SwiftShader Vulkan ICD: pure-software WebGL fallback for GPU-less / VM /
# blocklisted hosts (see app/gl_mode.py). Bundled next to the launcher so
# Chromium can route WebGL through SwiftShader (--use-angle=swiftshader) on any
# host without a GPU. The ICD json uses a relative library_path, so both files
# must sit together in usr/bin/swiftshader/. The vendored .so targets glibc 2.17
# so it loads on Ubuntu 20.04+ / Fedora.
if [ -f "$SCRIPT_DIR/packaging/swiftshader/vk_swiftshader_icd.json" ] && \
   [ -f "$SCRIPT_DIR/packaging/swiftshader/libvk_swiftshader.so" ]; then
    mkdir -p "$APPDIR/usr/bin/swiftshader"
    cp "$SCRIPT_DIR/packaging/swiftshader/vk_swiftshader_icd.json" "$APPDIR/usr/bin/swiftshader/vk_swiftshader_icd.json"
    cp "$SCRIPT_DIR/packaging/swiftshader/libvk_swiftshader.so" "$APPDIR/usr/bin/swiftshader/libvk_swiftshader.so"
    echo "  Bundled SwiftShader (software WebGL)"
else
    echo "WARNING: SwiftShader not found in packaging/swiftshader/; software WebGL will use Mesa llvmpipe" >&2
fi

# Standalone Python for resolve_python() -> on-demand Auto-Time venv
mkdir -p "$APPDIR/usr/lib/python-standalone"
cp -a "$PYSTANDALONE_DIR/." "$APPDIR/usr/lib/python-standalone/"
ln -sf ../lib/python-standalone/bin/python3 "$APPDIR/usr/bin/python"

# Vendored prebuilt wheels for Auto-Time deps that ship no binary wheel on PyPI.
# diffq==0.2.4 (Auto-Time quantizer) is sdist-only upstream; building it on
# the USER'S machine would need a C compiler most don't have. Build the cp312
# wheel HERE with this exact python-standalone interpreter so the tag matches
# the on-demand Auto-Time venv byte-for-byte. Cached in packaging/prebuilt-wheels/
# (reused across builds); needs gcc/cc/clang on the build machine
# (setup_build_env.sh installs one). Soft-fails like SwiftShader: a build
# without a compiler still succeeds, Auto-Time install just degrades to source.
WHEELS_SRC="$SCRIPT_DIR/packaging/prebuilt-wheels"
mkdir -p "$WHEELS_SRC"
if ! ls "$WHEELS_SRC"/diffq-0.2.4-*.whl >/dev/null 2>&1; then
    WHEEL_CC=""
    for c in cc gcc clang; do
        if command -v "$c" >/dev/null 2>&1; then WHEEL_CC="$c"; break; fi
    done
    if [ -n "$WHEEL_CC" ]; then
        echo "  Building vendored diffq wheel (compiler: $WHEEL_CC)..."
        if ! "$PYSTANDALONE_DIR/bin/python3" -m pip wheel --no-deps \
            -w "$WHEELS_SRC" "diffq==0.2.4" >"$BUILD_DIR/diffq-wheel.log" 2>&1; then
            echo "WARNING: diffq wheel build failed; tail of log:" >&2
            tail -5 "$BUILD_DIR/diffq-wheel.log" >&2 || true
            echo "WARNING: user machines will need a C compiler to install Auto-Time deps" >&2
        else
            echo "  Vendored diffq wheel built (cached in packaging/prebuilt-wheels/)"
        fi
    else
        echo "WARNING: no C compiler on PATH; skipping vendored diffq wheel (install gcc)" >&2
    fi
fi

if ls "$WHEELS_SRC"/*.whl >/dev/null 2>&1; then
    mkdir -p "$APPDIR/usr/share/aria-wheels"
    cp "$WHEELS_SRC"/*.whl "$APPDIR/usr/share/aria-wheels/"
    echo "  Bundled vendored wheels: $(ls "$WHEELS_SRC"/*.whl | wc -l) file(s) -> usr/share/aria-wheels"
else
    echo "WARNING: packaging/prebuilt-wheels/ empty; Auto-Time deps fall back to PyPI source builds" >&2
fi

# Desktop entry + icon
mkdir -p "$APPDIR/usr/share/applications"
mkdir -p "$APPDIR/usr/share/icons/hicolor/scalable/apps"
cp public/aria.desktop "$APPDIR/usr/share/applications/aria.desktop"
cp icons/Thumbnail.svg "$APPDIR/usr/share/icons/hicolor/scalable/apps/aria.svg"
cp icons/Thumbnail.svg "$APPDIR/aria.svg"
sed -i 's/^Exec=aria .*/Exec=Aria %U/' "$APPDIR/usr/share/applications/aria.desktop"

# Remove _crypt (deprecated) — it links libcrypt.so.1 which doesn't exist on
# glibc 2.34+ (Fedora 36+) and blocks linuxdeploy.
find "$APPDIR" -name "_crypt*.so" -delete 2>/dev/null || true

# ── 6. glibc guard + AppImage ────────────────────────────────────────
echo "[6/6] Checking glibc compatibility floor + building AppImage..."

MAX_GLIBC=""
MAX_FILE=""
while IFS= read -r -d '' elf; do
    req=$(readelf --version-info "$elf" 2>/dev/null | grep -oE 'GLIBC_[0-9.]+' | sort -V | tail -1 || true)
    if [ -n "$req" ]; then
        if [ -z "$MAX_GLIBC" ] || [ "$(printf '%s\n%s\n' "$req" "$MAX_GLIBC" | sort -V | tail -1)" = "$req" ]; then
            MAX_GLIBC="$req"
            MAX_FILE="${elf#$APPDIR/}"
        fi
    fi
done < <(find "$APPDIR" -type f \( -name "*.so" -o -name "*.so.*" -o -name "python*" -o -name "Aria-core" -o -name "mpv" -o -name "ffmpeg" -o -name "ffprobe" \) -not -name "libmvec.so.1" -not -name "libstdc++.so.6" -not -name "libvk_swiftshader.so" -print0 2>/dev/null)

if [ -n "$MAX_GLIBC" ]; then
    echo "  Max glibc requirement: $MAX_GLIBC  (in $MAX_FILE)"
    HIGH_NUM="${MAX_GLIBC#GLIBC_}"
    if "$BUILD_PY" -c "import sys; v=lambda s:[int(x) for x in s.split('.')]; sys.exit(0 if v('$HIGH_NUM')>v('$GLIBC_FLOOR') else 1)"; then
        echo "ERROR: $MAX_GLIBC exceeds the $GLIBC_FLOOR floor (build on an older base, or set GLIBC_FLOOR for a local-only build)." >&2
        exit 1
    fi
    echo "  OK: within the glibc $GLIBC_FLOOR floor"
fi

# Build the AppImage. linuxdeploy-plugin-qt is intentionally NOT used (the
# frozen app excludes Qt; the pinned runtime is copied in separately below).
# linuxdeploy is used ONLY to bundle shared-library deps into the AppDir; the
# actual AppImage is produced by appimagetool directly (with a pre-fetched
# runtime) because linuxdeploy's appimage output plugin downloads its own
# runtime over the network at assembly time, which is flaky in VMs.
LINUXDEPLOY="$SCRIPT_DIR/$BUILD_DIR/linuxdeploy-x86_64.AppImage"
if [ ! -f "$LINUXDEPLOY" ]; then
    echo "  Downloading linuxdeploy..."
    wget -q "https://github.com/linuxdeploy/linuxdeploy/releases/download/continuous/linuxdeploy-x86_64.AppImage" -O "$LINUXDEPLOY"
    chmod +x "$LINUXDEPLOY"
fi
# Pre-fetch the AppImage runtime so appimagetool never needs the network.
APPIMAGE_RUNTIME="$SCRIPT_DIR/$BUILD_DIR/type2-runtime-x86_64"
if [ ! -s "$APPIMAGE_RUNTIME" ]; then
    echo "  Downloading AppImage runtime..."
    wget -q "https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-x86_64" -O "$APPIMAGE_RUNTIME" || \
        echo "  ERROR: runtime download failed - run the build again once network is back" >&2
fi
# appimagetool itself (an AppImage, runs via APPIMAGE_EXTRACT_AND_RUN).
APPIMAGETOOL="$SCRIPT_DIR/$BUILD_DIR/appimagetool-x86_64.AppImage"
if [ ! -f "$APPIMAGETOOL" ]; then
    echo "  Downloading appimagetool..."
    wget -q "https://github.com/AppImage/AppImageKit/releases/download/continuous/appimagetool-x86_64.AppImage" -O "$APPIMAGETOOL"
    chmod +x "$APPIMAGETOOL"
fi
rm -f "$SCRIPT_DIR/$BUILD_DIR/$APPIMAGE_NAME"
(
    cd "$SCRIPT_DIR/$BUILD_DIR"
    export APPIMAGE_EXTRACT_AND_RUN=1
    # Shadow the outer $APPDIR (relative to project root) with a path
    # relative to the subshell's cwd. Without this, find "$APPDIR" resolves
    # to build/appimage/build/appimage/AppDir (double-nested, doesn't exist)
    # and every find -delete silently no-ops.
    APPDIR=AppDir
    # 0) Remove glibc/libstdc++ internals that exceed the floor. The system
    #    provides these; bundling them would cause "version not found" errors
    #    on older glibc.
    find "$APPDIR" -name "libmvec.so.1" -delete 2>/dev/null || true
    find "$APPDIR" -name "libstdc++.so.6" -delete 2>/dev/null || true
    # 1) Bundle shared-library deps (linuxdeploy without --output does no download).
    "$LINUXDEPLOY" --appdir AppDir
    # 1a) Bundle libgthread-2.0.so.0 for the on-demand PyQt6 runtime.
    #     PyQt6 links to it at runtime, but linuxdeploy doesn't scan the external
    #     Qt runtime dir. The library is a lightweight glibc stub (~3KB on glibc
    #     2.34+) from the same libglib2.0 package that already provides the
    #     bundled libglib-2.0.so.0.
    #     If the build machine lacks the file entirely (newer distros such as
    #     openSUSE Tumbleweed stopped shipping it — every g_thread_* symbol has
    #     lived in libglib-2.0 since glib 2.32), fall back to a relative symlink
    #     against the bundled libglib-2.0.so.0 so the loader always finds a file
    #     with that name and never falls through to an incompatible system copy.
    if [ -e /usr/lib/x86_64-linux-gnu/libgthread-2.0.so.0 ]; then
        cp -L /usr/lib/x86_64-linux-gnu/libgthread-2.0.so.0 "$APPDIR/usr/lib/"
        echo "  Bundled libgthread-2.0.so.0 for PyQt6 runtime"
    elif [ -e /usr/lib64/libgthread-2.0.so.0 ]; then
        cp -L /usr/lib64/libgthread-2.0.so.0 "$APPDIR/usr/lib/"
        echo "  Bundled libgthread-2.0.so.0 for PyQt6 runtime"
    elif [ -e "$APPDIR/usr/lib/libglib-2.0.so.0" ]; then
        ln -sf libglib-2.0.so.0 "$APPDIR/usr/lib/libgthread-2.0.so.0"
        echo "  Bundled libgthread-2.0.so.0 -> libglib-2.0.so.0 symlink for PyQt6 runtime"
    else
        echo "WARNING: libgthread-2.0.so.0 not found; AppRun will shim it at runtime" >&2
    fi
    # 1a-2) Bundle libatomic.so.1 for the on-demand PyQt6 runtime.
    #       The PyQt6 bindings link it, and some distros' base install patterns
    #       omit it (observed on openSUSE Tumbleweed). Tiny (~30 KB) gcc runtime
    #       depending only on libc + libgcc_s, so a build-machine copy works on
    #       any host that can run the AppImage at all.
    LIBATOMIC_SRC=""
    if [ -e /usr/lib/x86_64-linux-gnu/libatomic.so.1 ]; then
        LIBATOMIC_SRC=/usr/lib/x86_64-linux-gnu/libatomic.so.1
    elif [ -e /usr/lib64/libatomic.so.1 ]; then
        LIBATOMIC_SRC=/usr/lib64/libatomic.so.1
    fi
    if [ -n "$LIBATOMIC_SRC" ]; then
        cp -L "$LIBATOMIC_SRC" "$APPDIR/usr/lib/"
        echo "  Bundled libatomic.so.1 for PyQt6 runtime"
    else
        echo "WARNING: libatomic.so.1 not found on build machine; hosts without libatomic1 will fail to load PyQt6" >&2
    fi
    unset LIBATOMIC_SRC
    # 1b) Strip the host graphics/media stack that linuxdeploy bundles from the
    #     BUILD machine. These libraries are part of the standard Linux desktop
    #     stack on every distro since ~2017, and bundling the build machine's
    #     copies causes ABI/EGL/GLX conflicts when the AppImage runs on a newer
    #     distro (e.g. an Ubuntu-built AppImage crashing on Fedora/Arch with
    #     "GLOzone not found" / "Could not initialize GLX"). Removing them lets
    #     the RUNTIME host provide a self-consistent set.
    #     Also stripped: VA-API (libva), keyboard (libxkbcommon), regex
    #     (libpcre2), TLS (libssl/libcrypto), ICU and libxml2. These are part of
    #     every desktop's base set; bundling the build machine's copies can
    #     shadow the host's (older build base vs newer host) and crash the Qt
    #     WebEngine GPU process (libva), the xcb plugin (libxkbcommon), or load a
    #     duplicate ICU. Every target distro ships these, so removing the bundle
    #     copies lets the host's self-consistent set win. (Build base is now
    #     Ubuntu 24.04; the same reasoning still applies — never bundle the base.)
    find "$APPDIR" \( -type f -o -type l \) \( \
        -name 'libGL.so*' -o \
        -name 'libEGL.so*' -o \
        -name 'libGLX.so*' -o \
        -name 'libGLdispatch.so*' -o \
        -name 'libOpenGL.so*' -o \
        -name 'libglapi.so*' -o \
        -name 'libgbm.so*' -o \
        -name 'libdrm.so*' -o \
        -name 'libwayland-client.so*' -o \
        -name 'libwayland-cursor.so*' -o \
        -name 'libwayland-egl.so*' -o \
        -name 'libwayland-server.so*' -o \
        -name 'libepoxy.so*' -o \
        -name 'libdecor-0.so*' -o \
        -name 'libva.so*' -o \
        -name 'libva-x11.so*' -o \
        -name 'libva-wayland.so*' -o \
        -name 'libva-drm.so*' -o \
        -name 'libxkbcommon*.so*' -o \
        -name 'libpcre2*.so*' -o \
        -name 'libssl.so*' -o \
        -name 'libcrypto.so*' -o \
        -name 'libicu*.so.70*' -o \
        -name 'libxml2.so*' -o \
        -name 'libsystemd.so*' \
        \) -delete 2>/dev/null || true
    # libsystemd is a host ABI landmark: on distros whose coreutils link it
    # (Ubuntu 26.04), a build-machine copy with older versioned symbols
    # ("LIBSYSTEMD_254" not found) breaks cat/tee/uname for the launcher and
    # pip. Every target distro ships it, so never bundle it.

    # 1d) Dependency-closure gate: every DT_NEEDED of every bundled ELF must
    #     resolve inside the AppDir or on the runtime host's standard dirs.
    #     Catches holes like the intentional libxml2 strip above leaving
    #     bundled ffmpeg/libarchive/libbluray unsatisfied (openSUSE ships
    #     libxml2.so.16 - different soname - so the host cannot backfill).
    #     Known-safe gaps are auto-healed from Debian/Ubuntu packages; any
    #     unresolved remainder fails the build loudly instead of shipping.
    #     NOTE: heredoc body is flush-left because Python requires col-0.
    if ! command -v python3 >/dev/null 2>&1; then
        echo "WARNING: python3 not found; dependency-closure gate SKIPPED" >&2
    else
        echo "  Verifying shared-library dependency closure..."
        GATE_FIXED=0
        for GATE_ROUND in 1 2 3; do
            GATE_MISSING=$(python3 - "$APPDIR" <<'PYEOF'
import struct, sys
from collections import deque
from pathlib import Path

IMAGE = Path(sys.argv[1]).resolve()
HOST_DIRS = [Path(p) for p in ("/lib64", "/usr/lib64", "/lib/x86_64-linux-gnu",
                               "/usr/lib/x86_64-linux-gnu", "/lib", "/usr/lib")]
NON_FILE = {"linux-vdso.so.1"}

def needed_list(data):
    if data[:4] != b"\x7fELF" or data[4] not in (1, 2):
        return None
    b64 = data[4] == 2
    if b64:
        e_phoff = struct.unpack_from("<Q", data, 0x20)[0]
        e_phentsize = struct.unpack_from("<H", data, 0x36)[0]
        e_phnum = struct.unpack_from("<H", data, 0x38)[0]
    else:
        e_phoff = struct.unpack_from("<I", data, 0x1C)[0]
        e_phentsize = struct.unpack_from("<H", data, 0x2A)[0]
        e_phnum = struct.unpack_from("<H", data, 0x2C)[0]
    loads, dyn = [], None
    for i in range(e_phnum):
        o = e_phoff + i * e_phentsize
        p_type = struct.unpack_from("<I", data, o)[0]
        if b64:
            p_offset, p_vaddr, _pa, p_filesz = struct.unpack_from("<QQQQ", data, o + 8)
        else:
            p_offset, p_vaddr, _pa, p_filesz = struct.unpack_from("<IIII", data, o + 4)
        if p_type == 1:
            loads.append((p_vaddr, p_offset, p_filesz))
        elif p_type == 2:
            dyn = (p_offset, p_filesz)

    def v2o(v):
        for va, off, sz in loads:
            if va <= v < va + sz:
                return off + (v - va)
        return None

    if dyn is None:
        return []
    dyn_off, dyn_sz = dyn
    step, fmt = (16, "<qQ") if b64 else (8, "<iI")
    strtab_vaddr, raw = None, []
    for j in range(dyn_sz // step):
        tag, val = struct.unpack_from(fmt, data, dyn_off + j * step)
        if tag == 0:
            break
        raw.append((tag, val))
        if tag == 5:
            strtab_vaddr = val
    if strtab_vaddr is None:
        return []
    so = v2o(strtab_vaddr)
    if so is None:
        return []
    out = []
    for tag, val in raw:
        if tag == 1:
            end = data.find(b"\0", so + val)
            out.append(data[so + val:end].decode("utf-8", "replace"))
    return out

image_dirs = [IMAGE / "usr" / "lib"]
for d in (IMAGE / "usr" / "bin").rglob("_internal"):
    if d.is_dir():
        image_dirs.append(d)

def find_image(name):
    for d in image_dirs:
        cand = d / name
        real = cand.resolve() if cand.exists() else None
        if real and real.is_file():
            return real
    return None

def find_host(name):
    for d in HOST_DIRS:
        cand = d / name
        if cand.exists():
            return cand.resolve()
    return None

missing = {}
seen = set()
queue = deque()
seeds = []
bins = IMAGE / "usr" / "bin"
if bins.is_dir():
    seeds += [f for f in bins.rglob("*") if f.is_file()]
lib = IMAGE / "usr" / "lib"
if lib.is_dir():
    seeds += [f for f in lib.rglob("*") if f.is_file()]
for f in seeds:
    try:
        nd = needed_list(f.read_bytes())
    except OSError:
        continue
    if nd:
        queue.append((f.name, nd))

while queue:
    parent, nds = queue.popleft()
    pf = find_image(parent) or find_host(parent)
    pdir = pf.parent if pf else None
    for name in nds:
        if name in NON_FILE:
            continue
        if name.startswith("$ORIGIN"):
            rest = name[len("$ORIGIN"):].lstrip("/")
            cand = (pdir / rest) if pdir else None
            src = cand if cand and cand.exists() else (
                find_image(Path(rest).name) or find_host(Path(rest).name))
        else:
            src = find_image(name) or find_host(name)
        if src is None:
            missing.setdefault(name, set()).add(parent)
            continue
        key = (str(src), parent)
        if key in seen:
            continue
        seen.add(key)
        try:
            nd2 = needed_list(src.read_bytes())
        except OSError:
            missing.setdefault(name, set()).add(parent)
            continue
        if nd2:
            queue.append((name, nd2))

for name in sorted(missing):
    print(name)
PYEOF
) || { echo "ERROR: closure checker crashed:"; echo "$GATE_MISSING"; exit 1; }
            if [ -z "$GATE_MISSING" ]; then
                echo "  OK: dependency closure complete"
                break
            fi
            GATE_PROGRESS=0
            while IFS= read -r SONAME; do
                [ -z "$SONAME" ] && continue
                case "$SONAME" in
                    libxml2.so.2) GATE_PKGS="libxml2" ;;
                    libjack.so.0) GATE_PKGS="libjack-jackd2-0 libjack0" ;;
                    *) GATE_PKGS="" ;;
                esac
                for PKG in $GATE_PKGS; do
                    GATE_TMP=$(mktemp -d)
                    if (cd "$GATE_TMP" && apt-get download "$PKG" >/dev/null 2>&1); then
                        DEB=$(ls "$GATE_TMP"/*.deb 2>/dev/null | head -1)
                        if [ -n "$DEB" ] && dpkg -x "$DEB" "$GATE_TMP/x" 2>/dev/null; then
                            find "$GATE_TMP/x/usr/lib" -name "*.so*" \
                                -exec cp -a {} "$APPDIR/usr/lib/" \; 2>/dev/null
                            echo "    auto-bundled $SONAME from package '$PKG'"
                            GATE_PROGRESS=1
                        fi
                    fi
                    rm -rf "$GATE_TMP"
                    [ "$GATE_PROGRESS" = 1 ] && break
                done
                [ "$GATE_PROGRESS" = 1 ] && break
            done <<< "$GATE_MISSING"
            if [ "$GATE_PROGRESS" = 0 ]; then
                echo "ERROR: unresolved shared-library dependencies (no auto-fix):" >&2
                echo "$GATE_MISSING" | sed 's/^/  - /' >&2
                echo "The AppImage would fail on hosts lacking these sonames." >&2
                exit 1
            fi
        done
        unset GATE_ROUND GATE_MISSING GATE_PROGRESS GATE_FIXED SONAME GATE_PKGS PKG GATE_TMP DEB
    fi

    # 2) Bundle the pinned Qt runtime (self-contained default). Done AFTER
    #    linuxdeploy + the strip + the closure gate so linuxdeploy never scans
    #    the Qt tree (which would haul in host graphics libs) and the graphics
    #    strip never touches it. Reuses the same installer/resolver as the
    #    on-demand path, so the layout matches exactly.
    echo "  Bundling Qt runtime (PyQt6-WebEngine==$QT_BUNDLE_VERSION, self-contained)..."
    QT_RT_ABS="$SCRIPT_DIR/$BUILD_DIR/AppDir/usr/lib/qt-runtime"
    mkdir -p "$QT_RT_ABS"
    if ARIA_QT_RUNTIME="$QT_RT_ABS" "$BUILD_PY_ABS" \
         "$SCRIPT_DIR/packaging/qt_install.py" install \
         --target-version "$QT_BUNDLE_VERSION" \
         >>"$SCRIPT_DIR/$BUILD_DIR/qt-bundle.log" 2>&1; then
        echo "    bundled Qt $(cat "$QT_RT_ABS/.version" 2>/dev/null)"
    else
        echo "ERROR: failed to bundle the Qt runtime. Tail of $BUILD_DIR/qt-bundle.log:" >&2
        tail -25 "$SCRIPT_DIR/$BUILD_DIR/qt-bundle.log" >&2 || true
        echo "  (set QT_BUNDLE_VERSION to a resolvable version, or check network)" >&2
        exit 1
    fi

    # 2b) Sanity-check bundled external tools before packing. A corrupted
    #     mpv/ffprobe binary produces systemd core dumps on every launch, so
    #     fail the build here instead of shipping it.
    for tool in mpv ffmpeg ffprobe; do
        bin="$APPDIR/usr/bin/$tool"
        [ -x "$bin" ] || continue
        if [ "$tool" = "mpv" ]; then
            check_args=(--no-config --version)
        else
            check_args=(-version)
        fi
        if ! env -u LD_LIBRARY_PATH "$bin" "${check_args[@]}" >/dev/null 2>&1; then
            echo "ERROR: bundled $tool failed its self-test (corrupted binary?)." >&2
            echo "  Rebuild on a clean base or reinstall the $tool package, then try again." >&2
            exit 1
        fi
        echo "  Bundled $tool self-test OK"
    done

    # 3) Assemble the AppImage with the pre-fetched runtime (offline).
    if [ ! -s "$APPIMAGE_RUNTIME" ]; then
        echo "ERROR: no AppImage runtime available; cannot build" >&2
        exit 1
    fi
    # Cap mksquashfs to a few threads: on a small VM the default "all cores"
    # squeezes the desktop and looks like a hang. gzip is the fastest-to-build
    # compression appimagetool supports (this build only does gzip/xz; xz is
    # much slower and can take many minutes).
    "$APPIMAGETOOL" --runtime-file "$APPIMAGE_RUNTIME" \
        --comp "${APPIMAGE_COMP:-gzip}" \
        --mksquashfs-opt -processors --mksquashfs-opt "${APPIMAGE_MKSQ_PROC:-2}" \
        AppDir "$APPIMAGE_NAME"
)

# ── Smoke test ───────────────────────────────────────────────────────
# Guard against shipping a bundle that (a) has unresolved dependencies or
# (b) shadows host libraries so the launcher's own tools break.
if [ -x "$SCRIPT_DIR/packaging/smoke_test.sh" ]; then
    "$SCRIPT_DIR/packaging/smoke_test.sh" --appdir "$APPDIR"
    st=$?
    if [ "$st" = "1" ]; then
        echo "ERROR: smoke test FAILED; refusing to ship a broken bundle." >&2
        exit 1
    fi
fi

echo ""
echo "=== Build Complete ==="
APPIMAGE_OUT="$BUILD_DIR/$APPIMAGE_NAME"
if [ -f "$APPIMAGE_OUT" ]; then
    ( cd "$BUILD_DIR" && sha256sum "$APPIMAGE_NAME" > "$APPIMAGE_NAME.sha256" )
    echo "AppImage: $APPIMAGE_OUT"
    echo "Checksum: $APPIMAGE_OUT.sha256"
    cat "$APPIMAGE_OUT.sha256"
    ls -lh "$APPIMAGE_OUT" 2>/dev/null || true
else
    echo "WARNING: AppImage not found at $APPIMAGE_OUT" >&2
fi
