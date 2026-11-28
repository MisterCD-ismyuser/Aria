"""Optical disc support (CD/DVD/BD).

Phase 1 exposes drive/media/TOC detection. Playback, ripping, burning, backup,
and restore live in their own modules as they are implemented.
"""

from .detect import eject_drive, list_drives, probe_drive, status

__all__ = ["eject_drive", "list_drives", "probe_drive", "status"]
