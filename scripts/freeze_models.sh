#!/usr/bin/env bash
# Mirror Aria's Auto-Time models under the app's Hugging Face account (Option A).
# See packaging/freeze_models.py. Run once after `hf auth login`.
#
#   ./scripts/freeze_models.sh --dry-run      # show what would be uploaded
#   ./scripts/freeze_models.sh                # mirror repos + upload the RoFormer file
#   ./scripts/freeze_models.sh --force        # re-upload repos that are already mirrored
#
# Downloads use the standard HF cache (~/.cache/huggingface/hub) and resume
# after interruption; no second staging copy is made. Repos already fully
# mirrored are skipped.
set -euo pipefail
cd "$(dirname "$0")/.."

# Fail fast on a dead connection instead of hanging; rerun to resume.
export HF_HUB_DOWNLOAD_TIMEOUT="${HF_HUB_DOWNLOAD_TIMEOUT:-60}"

SITE="${ARIA_AUTO_TIME_SITE:-$HOME/.local/share/Aria/auto-time-venv/lib/python3.12/site-packages}"
if [ ! -d "$SITE" ]; then
    echo "ERROR: Auto-Time packages not found at $SITE" >&2
    echo "       Run Auto-Time once (or set ARIA_AUTO_TIME_SITE)." >&2
    exit 1
fi
PY="${PYTHON:-python3}"
exec env PYTHONPATH="$SITE" "$PY" packaging/freeze_models.py "$@"
