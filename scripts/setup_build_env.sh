#!/bin/bash
# One-time setup of the Aria AppImage build environment (Ubuntu/Debian).
#
# Installs everything scripts/build_appimage.sh needs EXCEPT the standalone Python
# (that's downloaded by the build script itself) and the project source.
#
# Run as root or with sudo:
#   sudo bash scripts/setup_build_env.sh
#
# On other distros, install the equivalent of: binutils, mpv, curl, wget,
# git, tar, and Node.js 20.19+ or 22.12+ (npm).
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
    echo "This script needs root. Run: sudo bash scripts/setup_build_env.sh" >&2
    exit 1
fi

export DEBIAN_FRONTEND=noninteractive

# Install only packages that exist on THIS release. Ubuntu 24.04 renamed many
# libraries in the 64-bit time_t transition (libfoo -> libfoot64), so a fixed
# list breaks on one release or the other. Filter by availability and install
# the intersection.
apt_install_existing() {
    local p pkgs=""
    for p in "$@"; do
        # `apt-cache show` can list a name that has NO install candidate on this
        # release (e.g. pre-t64 names like libasound2 on 24.04). Require a real
        # candidate, otherwise apt-get install aborts the whole run.
        if apt-cache show "$p" >/dev/null 2>&1 && \
           ! apt-cache policy "$p" 2>/dev/null | grep -q 'Candidate: (none)'; then
            pkgs="$pkgs $p"
        fi
    done
    [ -n "$pkgs" ] || return 0
    # shellcheck disable=SC2086
    if ! apt-get install -y --no-install-recommends $pkgs; then
        # A single bad/conflicting name must never abort setup: retry one by one.
        for p in $pkgs; do
            apt-get install -y --no-install-recommends "$p" || true
        done
    fi
    return 0
}

echo "=== Installing system build tools ==="
apt-get update
# binutils provides objdump (PyInstaller) + readelf (glibc guard).
# gcc builds the vendored cp312 wheels (packaging/prebuilt-wheels/) for Auto-Time
# deps that ship no binary wheel on PyPI (e.g. diffq).
# mpv/ffmpeg/ffprobe are bundled into the AppImage (metadata extraction etc.).
# libfuse2(t64) is needed to RUN the resulting AppImage.
apt_install_existing \
    curl wget git tar file binutils gcc mpv ffmpeg ca-certificates \
    libfuse2 libfuse2t64

echo "=== Installing runtime libraries (so the AppImage bundles them) ==="
# An AppImage only contains libraries present on the build machine, so a
# minimal box would ship an incomplete AppImage (e.g. missing libatomic ->
# "cannot open shared object file" at runtime). Install the runtime deps of
# Qt WebEngine + the app so linuxdeploy bundles them all. Names given in both
# pre-/post-t64 forms; apt_install_existing keeps whichever exists.
apt_install_existing \
    libatomic1 libglib2.0-0 libglib2.0-0t64 libnss3 libnspr4 libx11-6 \
    libxcomposite1 libxdamage1 libxrandr2 libxkbcommon0 libxtst6 libxkbfile1 \
    libasound2 libasound2t64 libcups2 libcups2t64 libegl1 libgbm1 libdrm2 libgl1 \
    libdbus-1-3 libfontconfig1 libfreetype6 libpcre2-8-0 libcairo2 \
    libatk1.0-0 libatk1.0-0t64 libatspi2.0-0 libatspi2.0-0t64 \
    libpulse0 libpulse0t64

echo "=== Ensuring Node.js 20.19+ or 22.12+ (npm) ==="
if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 && \
   node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22 || (a===22 && b>=12) || (a===20 && b>=19) ? 0 : 1)' >/dev/null 2>&1; then
    echo "  Node $(node --version) already present."
else
    # Vite 8 requires Node 20.19+ / 22.12+; Ubuntu 24.04 ships Node 18.
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y --no-install-recommends nodejs
fi

echo ""
echo "Build environment ready. Now run:"
echo "  ./scripts/build_appimage.sh"
