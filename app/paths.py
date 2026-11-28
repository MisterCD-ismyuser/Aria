"""Central path resolution for all Aria data/config/cache/state locations.

Follows the XDG Base Directory spec:
  config  -> $XDG_CONFIG_HOME (default ~/.config)/Aria        (settings)
  data    -> $XDG_DATA_HOME   (default ~/.local/share)/Aria   (user data)
  cache   -> $XDG_CACHE_HOME  (default ~/.cache)/Aria         (regenerable caches)
  state   -> $XDG_STATE_HOME  (default ~/.local/state)/Aria   (runtime state/logs)

Before the XDG split everything lived under ~/.config/Aria. migrate_legacy()
moves those legacy items into the new locations on first run.
"""

import os
import shutil
from pathlib import Path


def _base(env: str, default: str) -> Path:
    return Path(os.environ.get(env, default))


CONFIG_DIR = _base("XDG_CONFIG_HOME", str(Path.home() / ".config")) / "Aria"
DATA_DIR = _base("XDG_DATA_HOME", str(Path.home() / ".local" / "share")) / "Aria"
CACHE_DIR = _base("XDG_CACHE_HOME", str(Path.home() / ".cache")) / "Aria"
STATE_DIR = _base("XDG_STATE_HOME", str(Path.home() / ".local" / "state")) / "Aria"

# ── Config (settings) ────────────────────────────────────────────────
CONFIG_FILE = CONFIG_DIR / "config.json"
THEMES_FILE = CONFIG_DIR / "custom_themes.json"

# ── Data (user data, non-regenerable) ────────────────────────────────
DB_FILE = DATA_DIR / "library.db"
BACKUPS_DIR = DATA_DIR / "backups"
EDITOR_HISTORY_FILE = DATA_DIR / "editor_history.json"
EDITOR_SESSION_FILE = DATA_DIR / "editor_session.json"
AI_VENV_DIR = DATA_DIR / "ai-venv"

# Covers: downloaded art is regenerable, but user-assigned covers are data,
# so all covers live under the data dir (never wiped by cache cleaners).
COVERS_DIR = DATA_DIR / "covers"
PLAYLIST_COVERS_DIR = COVERS_DIR / "playlist"
ARTIST_IMG_DIR = COVERS_DIR / "artists"
PENDING_COVERS_DIR = COVERS_DIR / "_pending"
RADIO_FAVICON_DIR = COVERS_DIR / "radio"


def is_valid_image_bytes(data: bytes) -> bool:
    """Return True when data starts with a known raster image signature."""
    if not data:
        return False
    head = data[:32]
    if head.startswith(b"\xff\xd8\xff"):
        return True
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return True
    if head.startswith(b"GIF87a") or head.startswith(b"GIF89a"):
        return True
    if head.startswith(b"BM"):
        return True
    if head.startswith(b"RIFF") and head[8:12] == b"WEBP":
        return True
    if head[4:12] in (b"ftypavif", b"ftypheic", b"ftypheix", b"ftypmif1"):
        return True
    return False


def is_valid_image_file(path: str) -> bool:
    """Return True when path exists and looks like a real image file."""
    if not path:
        return False
    try:
        with open(path, "rb") as f:
            return is_valid_image_bytes(f.read(32))
    except Exception:
        return False


def repair_artist_image_path(image_path: str) -> str:
    """Return a usable artist image path.

    The pre-XDG migration moved cover files from ~/.config/Aria/covers to
    the current data dir, but cached artist entries kept their old absolute
    paths. If the cached path is gone but the same filename exists in the
    current artists dir, use the moved file. Invalid files (for example an
    HTML page saved with a .jpg extension) are treated as missing.
    """
    if not image_path:
        return image_path
    try:
        if is_valid_image_file(image_path):
            return image_path
        moved = ARTIST_IMG_DIR / Path(image_path).name
        if moved.is_file() and is_valid_image_file(str(moved)):
            return str(moved)
    except Exception:
        pass
    return ""

# ── Cache (regenerable) ──────────────────────────────────────────────
RADIO_STATIONS_CACHE = CACHE_DIR / "radio_stations.json"
ARTIST_BIO_CACHE_FILE = CACHE_DIR / "artist_bio_cache.json"
MB_CACHE_FILE = CACHE_DIR / "musicbrainz_cache.json"
BOOK_CACHE_DIR = CACHE_DIR / "book_cache"
AUDIO_SEPARATOR_MODEL_DIR = CACHE_DIR / "audio-separator"

# ── State (runtime state / logs) ─────────────────────────────────────
SMART_DJ_LOG = STATE_DIR / "smart_dj.log"
MPRIS_INSTANCE_FILE = STATE_DIR / "mpris_instance"


# ── Legacy migration ─────────────────────────────────────────────────

# (legacy_name_in_config_dir, destination)
_LEGACY_ITEMS = [
    ("library.db", DB_FILE),
    ("backups", BACKUPS_DIR),
    ("editor_history.json", EDITOR_HISTORY_FILE),
    ("editor_session.json", EDITOR_SESSION_FILE),
    ("covers", COVERS_DIR),
    ("playlist-covers", PLAYLIST_COVERS_DIR),
    ("caches", CACHE_DIR),
    ("artist_bio_cache.json", ARTIST_BIO_CACHE_FILE),
    ("musicbrainz_cache.json", MB_CACHE_FILE),
    ("book_cache", BOOK_CACHE_DIR),
    ("smart_dj.log", SMART_DJ_LOG),
    ("mpris_instance", MPRIS_INSTANCE_FILE),
    ("ai-venv", AI_VENV_DIR),
]


def migrate_legacy() -> list[str]:
    """Move data that lived under ~/.config/Aria (pre-XDG) to the new
    locations. Idempotent and safe to call on every startup: items that
    are already in place are skipped, existing destination files are never
    overwritten. Returns the list of migrated item names."""
    legacy_dir = Path(os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config"))) / "Aria"
    if not legacy_dir.is_dir():
        return []

    migrated: list[str] = []
    for name, dest in _LEGACY_ITEMS:
        src = legacy_dir / name
        if not src.exists() and not src.is_symlink():
            continue
        try:
            if dest.exists() or dest.is_symlink():
                if src.is_dir() and not src.is_symlink():
                    # Merge directory contents into the existing destination.
                    dest.mkdir(parents=True, exist_ok=True)
                    for child in list(src.iterdir()):
                        target = dest / child.name
                        if not target.exists() and not target.is_symlink():
                            shutil.move(str(child), str(target))
                    try:
                        src.rmdir()
                    except OSError:
                        pass
                    migrated.append(name + " (merged)")
                else:
                    # File already present at the destination: keep the
                    # existing one, never overwrite.
                    migrated.append(name + " (skipped: exists)")
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(src), str(dest))
            migrated.append(name)
        except Exception:
            # Never let a single item abort the rest of the migration.
            migrated.append(name + " (failed)")
    return migrated
