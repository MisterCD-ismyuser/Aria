#!/usr/bin/env python3
"""One-time migration: move Aria data from ~/.config/Aria into the XDG layout.

Old layout (everything in $XDG_CONFIG_HOME/Aria):
    config.json, custom_themes.json          -> stay (config dir)
    library.db, backups/, editor_*.json      -> $XDG_DATA_HOME/Aria   (~/.local/share/Aria)
    covers/, playlist-covers/                -> $XDG_DATA_HOME/Aria/covers/...
    caches/, artist_bio_cache.json,
    musicbrainz_cache.json, book_cache/      -> $XDG_CACHE_HOME/Aria  (~/.cache/Aria)
    smart_dj.log, mpris_instance             -> $XDG_STATE_HOME/Aria  (~/.local/state/Aria)
    ai-venv/                                 -> $XDG_DATA_HOME/Aria

The app also runs this automatically on startup, so running this script is
optional but recommended before first launching the new build. It is
idempotent: nothing already in place is overwritten or removed.

Usage:
    python3 scripts/migrate_xdg.py
"""

import sys
from pathlib import Path

# Make the app package importable regardless of CWD.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.paths import CONFIG_DIR, DATA_DIR, CACHE_DIR, STATE_DIR, migrate_legacy


def main() -> int:
    print("Aria XDG path migration")
    print("  config: %s" % CONFIG_DIR)
    print("  data:   %s" % DATA_DIR)
    print("  cache:  %s" % CACHE_DIR)
    print("  state:  %s" % STATE_DIR)
    print()

    migrated = migrate_legacy()
    if not migrated:
        print("Nothing to migrate (already in the XDG layout).")
        return 0

    print("Migrated:")
    for item in migrated:
        print("  - %s" % item)
    print()
    print("Done. It is safe to delete any remaining folders under %s" % CONFIG_DIR)
    return 0


if __name__ == "__main__":
    sys.exit(main())
