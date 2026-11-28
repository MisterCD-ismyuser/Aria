"""MusicBrainz Disc ID calculation (CD Index algorithm)."""

from __future__ import annotations

import base64
import hashlib


def compute_disc_id(tracks: list[dict], leadout_lba: int | None) -> str:
    """Return the 28-character MusicBrainz Disc ID for a TOC.

    `tracks` entries need `number` and `start_lba` (Linux CDROM LBA, first
    track at 0). `leadout_lba` is the lead-out track LBA. Returns "" when the
    TOC is incomplete.
    """
    if not tracks or leadout_lba is None:
        return ""

    first = int(tracks[0].get("number") or 0)
    last = int(tracks[-1].get("number") or 0)
    if first < 1 or last < first:
        return ""

    offsets = [0] * 99
    for track in tracks:
        try:
            number = int(track.get("number") or 0)
            start = int(track.get("start_lba") or 0)
        except (TypeError, ValueError):
            continue
        if 1 <= number <= 99:
            offsets[number - 1] = start + 150

    payload = f"{first:02X}{last:02X}{int(leadout_lba) + 150:08X}"
    payload += "".join(f"{offset:08X}" for offset in offsets)

    digest = hashlib.sha1(payload.encode("ascii")).digest()
    return (
        base64.b64encode(digest)
        .decode("ascii")
        .replace("+", ".")
        .replace("/", "_")
        .replace("=", "-")
    )
