#!/bin/bash
# Aria Desktop - Dependency installer
# Handles the audio-separator/beartype conflict automatically.
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$SCRIPT_DIR"

# Find a working Python — bundled standalone first, then pyenv, then system.
find_python() {
    # Bundled standalone (ships with the project, no system deps needed)
    local bundled="$SCRIPT_DIR/build/appimage/python-standalone/bin/python3.12"
    if [ -x "$bundled" ] && "$bundled" --version >/dev/null 2>&1; then
        echo "$bundled"
        return
    fi
    # pyenv (if installed on this machine)
    if command -v pyenv &>/dev/null; then
        pyenv local 3.12 2>/dev/null || true
        if python3 -c "import sys; assert sys.version_info >= (3,12)" 2>/dev/null; then
            echo "python3"
            return
        fi
    fi
    # System python3 (whatever version is available)
    echo "python3"
}

PYTHON=$(find_python)
echo "Using: $PYTHON ($($PYTHON --version))"

# Recreate venv if missing or broken (e.g. symlinks pointing to another machine)
if [ ! -d "venv" ] || ! "venv/bin/python" -c "import sys; assert sys.prefix != sys.base_prefix" 2>/dev/null; then
    echo "Creating virtual environment..."
    rm -rf venv
    "$PYTHON" -m venv venv
fi

source venv/bin/activate

# Use the public PyPI index, ignore the user's pip config/env, and don't reuse
# pip's cache. A local mirror or a stale cached wheel can serve a rebuilt file
# whose hash no longer matches a lock/constraint (e.g. xxhash). If you need a
# mirror, run: ARIA_PIP_INDEX=https://your.mirror/simple ./scripts/install.sh
PIP_INDEX="${ARIA_PIP_INDEX:-https://pypi.org/simple}"
PIP_CMD=(pip --isolated install --no-cache-dir --index-url "$PIP_INDEX")

echo "Installing dependencies..."
"${PIP_CMD[@]}" --upgrade pip

# Step 1: Install audio-separator without its dependency pins
# (audio-separator pins beartype<0.19 but needs 0.20+ at runtime)
echo "[1/3] Installing audio-separator (no deps)..."
"${PIP_CMD[@]}" --no-deps "audio-separator>=0.44"

# Step 2: Install everything else from requirements.txt
echo "[2/3] Installing remaining dependencies..."
"${PIP_CMD[@]}" -r requirements.txt

# Step 3: Force beartype 0.20+ AFTER requirements.txt (pip resolver may downgrade it)
echo "[3/3] Upgrading beartype for compatibility..."
"${PIP_CMD[@]}" "beartype>=0.20"

# Note: ebook conversion now uses the bundled ebook_convert package (app/ebook_convert/).
# Dependencies (lxml, pdfminer.six, mammoth, PyMuPDF, Pillow) are installed via requirements.txt above.

echo ""
echo "Installing Node dependencies..."
npm install

echo ""
echo "Building frontend..."
npm run build

echo ""
echo "Done. Activate with: source venv/bin/activate"
