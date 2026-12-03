#!/usr/bin/env bash
# Build the frozen Auto-Time runtime tarballs (see packaging/build_auto_time_venvs.py).
#
# Run on the SAME base as the AppImage: Ubuntu 24.04, Python 3.12, glibc 2.39.
# Produces dist-at/aria-at-<variant>-r<N>.tar.zst + dist-at/manifest.json.
#
# Usage:
#   ./scripts/build_auto_time_venvs.sh            # all (cpu, cuda12, cuda128, rocm, xpu)
#   ./scripts/build_auto_time_venvs.sh cpu rocm   # subset
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$SCRIPT_DIR"

PY="${PYTHON:-python3.12}"
command -v "$PY" >/dev/null 2>&1 || PY=python3

if [ "$(id -u)" = "0" ]; then
    echo "WARNING: running as root — outputs in the shared folder will be root-owned." >&2
    echo "         Run as your normal user instead (the share is world-writable)." >&2
fi

command -v zstd >/dev/null 2>&1 || {
    echo "ERROR: 'zstd' not found. Install it: sudo apt-get install -y zstd" >&2
    exit 1
}
if ! "$PY" -c "import ensurepip" >/dev/null 2>&1; then
    echo "ERROR: $PY cannot create virtualenvs (ensurepip missing)." >&2
    echo "  sudo apt-get install -y python3.12-venv python3-pip" >&2
    exit 1
fi

echo "=== Auto-Time runtime build (python: $($PY --version 2>&1)) ==="
exec "$PY" packaging/build_auto_time_venvs.py "$@"
