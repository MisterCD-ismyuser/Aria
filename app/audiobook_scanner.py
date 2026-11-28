"""Audiobook scanner — discovers audiobooks from folders and extracts metadata."""

import json
import logging
import os
import sqlite3
import subprocess
import urllib.request
from pathlib import Path

from app.library import _connect, AUDIO_EXTENSIONS
from app.cue_parser import parse_cue_file, find_cue_for_file
from app._binaries import resolve_bin

FFMPEG = resolve_bin("ffmpeg", "FFMPEG_BIN")
FFPROBE = resolve_bin("ffprobe", "FFPROBE_BIN")

logger = logging.getLogger(__name__)

AUDIOBOOK_EXTENSIONS = {'.mp3', '.flac', '.wav', '.ogg', '.oga', '.m4a', '.aac',
                        '.wma', '.opus', '.aiff', '.aif', '.ape', '.m4b',
                        '.tta', '.tak', '.wv', '.mka', '.w64', '.caf',
                        '.mp1', '.mp2', '.spx', '.dsf'}

COVER_NAMES = ("cover.jpg", "cover.png", "folder.jpg", "folder.png",
               "front.jpg", "front.png", "AlbumArt.jpg")


def _tag(tags: dict, key: str) -> str | None:
    """Case-insensitive tag lookup."""
    for k, v in tags.items():
        if k.lower() == key.lower() and v:
            return v
    return None


def _extract_chapter_info(file_path: Path) -> dict:
    """Extract metadata from a single audio file using ffprobe."""
    title = file_path.stem
    duration_ms = 0
    tags = {}

    try:
        result = subprocess.run(
            [FFPROBE, "-v", "quiet", "-print_format", "json",
             "-show_format", "-show_streams", str(file_path)],
            capture_output=True, text=True, timeout=10,
        )
        if result.returncode == 0 and result.stdout:
            data = json.loads(result.stdout)
            fmt = data.get("format", {})
            if "duration" in fmt:
                duration_ms = int(float(fmt["duration"]) * 1000)

            tags = fmt.get("tags", {})
            if not tags.get("title"):
                for s in data.get("streams", []):
                    if s.get("codec_type") == "audio" and s.get("tags"):
                        tags = s["tags"]
                        break

            title = _tag(tags, "title") or title
    except Exception:
        pass

    return {
        "title": title,
        "duration_ms": duration_ms,
        "artist": _tag(tags, "artist") or "",
        "album": _tag(tags, "album") or "",
        "series": _tag(tags, "series") or "",
        "part": _tag(tags, "part") or "",
        "narrator": _tag(tags, "narrator") or _tag(tags, "performer") or "",
        "description": _tag(tags, "description") or _tag(tags, "synopsis") or "",
    }


def _detect_cover_art(folder: Path) -> str:
    """Check for cover art in the book folder, then in the first audio file."""
    # 1. Check local art files
    for name in COVER_NAMES:
        cand = folder / name
        if cand.is_file():
            return str(cand)

    # 2. Check embedded art in first audio file
    for ext in AUDIOBOOK_EXTENSIONS:
        for f in folder.iterdir():
            if f.suffix.lower() == ext and f.is_file():
                try:
                    result = subprocess.run(
                        [FFPROBE, "-v", "quiet", "-print_format", "json",
                         "-show_streams", "-select_streams", "v", str(f)],
                        capture_output=True, text=True, timeout=5,
                    )
                    if result.returncode == 0 and result.stdout:
                        data = json.loads(result.stdout)
                        for s in data.get("streams", []):
                            if s.get("disposition", {}).get("attached_pic") == 1:
                                cover_path = folder / "cover.jpg"
                                subprocess.run(
                                    [FFMPEG, "-y", "-i", str(f),
                                     "-an", "-vcodec", "copy", str(cover_path)],
                                    capture_output=True, timeout=30,
                                )
                                if cover_path.is_file():
                                    return str(cover_path)
                except Exception:
                    pass
                break  # Only check first audio file
    return ""


def _extract_m4b_chapters(file_path: Path) -> list[dict]:
    """Extract chapter markers from M4B files using ffprobe."""
    try:
        result = subprocess.run(
            [FFPROBE, "-v", "quiet", "-print_format", "json",
             "-show_chapters", str(file_path)],
            capture_output=True, text=True, timeout=10,
        )
        if result.returncode == 0 and result.stdout:
            data = json.loads(result.stdout)
            chapters = data.get("chapters", [])
            if chapters:
                result_chapters = []
                for i, ch in enumerate(chapters):
                    start_ms = int(float(ch.get("start_time", 0)) * 1000)
                    end_ms = int(float(ch.get("end_time", 0)) * 1000)
                    ch_tags = ch.get("tags", {})
                    title = (_tag(ch_tags, "title") or
                             _tag(ch_tags, "metadata") or
                             f"Chapter {i + 1}")
                    result_chapters.append({
                        "chapter_num": i + 1,
                        "title": title,
                        "start_ms": start_ms,
                        "duration_ms": end_ms - start_ms,
                    })
                return result_chapters
    except Exception:
        pass
    return []


def scan_audiobook_folder(folder_path: str, progress_callback=None, on_book=None) -> list[dict]:
    """Scan a folder for audiobooks. Each top-level subfolder = one book.

    Args:
        folder_path: Root folder containing audiobook subfolders.
        progress_callback: Optional callable(book_name, status, current, total).
        on_book: Optional callable(book_dict) called after each book is scanned.

    Returns:
        List of dicts with book metadata and chapters.
    """
    root = Path(folder_path).expanduser().resolve()
    if not root.is_dir():
        logger.warning("[AudiobookScanner] Folder not found: %s", folder_path)
        return []

    books = []
    # Each top-level subfolder is a book
    subdirs = sorted([d for d in root.iterdir()
                      if d.is_dir() and not d.name.startswith(".")],
                     key=lambda d: d.name.lower())

    # Also check if root itself contains audio files directly (single-book folder)
    root_audio = [f for f in root.iterdir()
                  if f.is_file() and f.suffix.lower() in AUDIOBOOK_EXTENSIONS]
    if root_audio and not subdirs:
        # Root is a single book folder
        subdirs = [root]

    total = len(subdirs)
    for idx, book_dir in enumerate(subdirs):
        book_name = book_dir.name
        if progress_callback:
            progress_callback(book_name, "scanning", idx + 1, total)

        # Find all audio files in this book folder (non-recursive for flat chapters,
        # recursive for nested structures like Disc 1/, Chapter 01/, etc.)
        audio_files = []
        for f in sorted(book_dir.rglob("*")):
            if f.is_file() and f.suffix.lower() in AUDIOBOOK_EXTENSIONS:
                audio_files.append(f)

        if not audio_files:
            continue

        # Extract metadata from each chapter
        chapters = []
        total_duration = 0
        book_title = ""
        book_author = ""
        book_series = ""
        book_number = 0.0
        book_narrator = ""
        book_description = ""

        # Check for CUE files first
        cue_chapters = None
        for audio_file in audio_files:
            cue_path = find_cue_for_file(audio_file)
            if cue_path:
                cue_data = parse_cue_file(cue_path)
                if cue_data and cue_data["chapters"]:
                    cue_chapters = cue_data
                    if not book_title and cue_data["title"]:
                        book_title = cue_data["title"]
                    if not book_author and cue_data["performer"]:
                        book_author = cue_data["performer"]
                    break

        if cue_chapters:
            # CUE file defines chapters for a single audio file
            audio_file = audio_files[0]  # CUE references the main file
            info = _extract_chapter_info(audio_file)
            if not book_title and info["title"]:
                book_title = info["title"]
            if not book_author and info["artist"]:
                book_author = info["artist"]
            if not book_narrator and info["narrator"]:
                book_narrator = info["narrator"]
            if not book_description and info["description"]:
                book_description = info["description"]
            if not book_series and info["series"]:
                book_series = info["series"]
            if not book_number and info["part"]:
                try:
                    book_number = float(info["part"])
                except ValueError:
                    pass

            # Build chapters from CUE data
            for i, cue_ch in enumerate(cue_chapters["chapters"]):
                # Calculate duration as difference between consecutive start times
                if i + 1 < len(cue_chapters["chapters"]):
                    next_start = cue_chapters["chapters"][i + 1]["start_ms"]
                    duration = next_start - cue_ch["start_ms"]
                else:
                    duration = max(0, info["duration_ms"] - cue_ch["start_ms"])

                chapters.append({
                    "chapter_num": cue_ch["chapter_num"],
                    "title": cue_ch["title"] or f"Chapter {cue_ch['chapter_num']}",
                    "file_path": str(Path(cue_ch["file_path"]).resolve()) if Path(cue_ch["file_path"]).is_file() else str(audio_file),
                    "duration_ms": duration,
                    "start_ms": cue_ch["start_ms"],
                })
                total_duration = max(total_duration, cue_ch["start_ms"] + duration)

            if not book_title:
                book_title = book_name

        else:
            # No CUE file — check for M4B chapters or treat each file as a chapter
            for i, audio_file in enumerate(audio_files):
                info = _extract_chapter_info(audio_file)
                if not book_title and info["title"]:
                    book_title = info["title"]
                if not book_author and info["artist"]:
                    book_author = info["artist"]
                if not book_narrator and info["narrator"]:
                    book_narrator = info["narrator"]
                if not book_description and info["description"]:
                    book_description = info["description"]
                if not book_series and info["series"]:
                    book_series = info["series"]
                if not book_number and info["part"]:
                    try:
                        book_number = float(info["part"])
                    except ValueError:
                        pass

                # For M4B files with embedded chapters, use chapter markers
                if audio_file.suffix.lower() == ".m4b" and i == 0:
                    m4b_chapters = _extract_m4b_chapters(audio_file)
                    if m4b_chapters:
                        # M4B has chapter markers — treat as single file with chapters
                        for ch in m4b_chapters:
                            chapters.append({
                                "chapter_num": ch["chapter_num"],
                                "title": ch["title"],
                                "file_path": str(audio_file),
                                "duration_ms": ch["duration_ms"],
                                "start_ms": ch["start_ms"],
                            })
                        total_duration = max(total_duration,
                                             sum(c["duration_ms"] for c in m4b_chapters))
                        if not book_title:
                            book_title = book_name
                        break  # M4B is the only file for this book
                else:
                    # Regular audio file — each file is a chapter
                    chapters.append({
                        "chapter_num": i + 1,
                        "title": info["title"],
                        "file_path": str(audio_file),
                        "duration_ms": info["duration_ms"],
                        "start_ms": total_duration,
                    })
                    total_duration += info["duration_ms"]

        if not chapters:
            continue

        # Use folder name as fallback title
        if not book_title:
            book_title = book_name

        # Detect cover art
        cover_art = _detect_cover_art(book_dir)

        books.append({
            "title": book_title,
            "author": book_author,
            "series": book_series,
            "book_number": book_number,
            "narrator": book_narrator,
            "description": book_description,
            "cover_art": cover_art,
            "folder_path": str(book_dir),
            "duration_ms": total_duration,
            "chapters": chapters,
        })
        if on_book:
            on_book(books[-1])

    if progress_callback:
        progress_callback("", "done", total, total)

    return books


def save_audiobooks_to_db(books: list[dict]) -> int:
    """Save scanned audiobooks to the database. Returns count of books saved."""
    conn = _connect()
    try:
        count = 0
        for book in books:
            # Skip books already in the database — rescans should not overwrite
            # user-edited data (series, book_number, wiki_description, etc.)
            existing = conn.execute(
                "SELECT id FROM audiobooks WHERE folder_path = ?",
                (book["folder_path"],)
            ).fetchone()
            if existing:
                continue

            # Insert new audiobook
            conn.execute(
                """INSERT INTO audiobooks (title, author, narrator, series,
                   book_number, description, cover_art, folder_path, duration_ms)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (book["title"], book["author"], book["narrator"],
                 book.get("series", ""), book.get("book_number", 0.0),
                 book["description"], book["cover_art"],
                 book["folder_path"], book["duration_ms"])
            )
            audiobook_id = conn.execute(
                "SELECT id FROM audiobooks WHERE folder_path = ?",
                (book["folder_path"],)
            ).fetchone()[0]

            # Insert chapters
            cumulative_ms = 0
            for ch in book["chapters"]:
                conn.execute(
                    """INSERT INTO audiobook_chapters
                       (audiobook_id, chapter_num, title, file_path,
                        duration_ms, start_ms)
                       VALUES (?, ?, ?, ?, ?, ?)""",
                    (audiobook_id, ch["chapter_num"], ch["title"],
                     ch["file_path"], ch["duration_ms"], ch["start_ms"])
                )
                cumulative_ms += ch["duration_ms"]

            count += 1

        conn.commit()
        logger.info("[AudiobookScanner] Saved %d audiobooks to database", count)
        return count
    finally:
        conn.close()


def purge_missing_audiobooks(found_folder_paths: set[str]) -> int:
    """Remove audiobooks whose folder_path is not in the found set.

    Args:
        found_folder_paths: Set of folder paths that were found during the scan.

    Returns:
        Count of audiobooks removed.
    """
    conn = _connect()
    try:
        # Find audiobooks not in the found set
        rows = conn.execute("SELECT id, folder_path FROM audiobooks").fetchall()
        to_delete = [r["id"] for r in rows if r["folder_path"] not in found_folder_paths]
        if not to_delete:
            return 0

        # Delete chapters first (foreign key)
        placeholders = ",".join("?" * len(to_delete))
        conn.execute(f"DELETE FROM audiobook_chapters WHERE audiobook_id IN ({placeholders})", to_delete)
        conn.execute(f"DELETE FROM audiobooks WHERE id IN ({placeholders})", to_delete)
        conn.commit()
        logger.info("[AudiobookScanner] Purged %d missing audiobooks", len(to_delete))
        return len(to_delete)
    finally:
        conn.close()


def get_audiobook_folders() -> list[dict]:
    """Return distinct audiobook folders with book count and total duration."""
    conn = _connect()
    try:
        rows = conn.execute(
            """SELECT folder_path, COUNT(*) as count, SUM(duration_ms) as duration
               FROM audiobooks GROUP BY folder_path"""
        ).fetchall()
        result = []
        for r in rows:
            result.append({
                "folder": r["folder_path"],
                "count": r["count"],
                "total_duration_ms": r["duration"] or 0,
            })
        return sorted(result, key=lambda f: f["folder"].lower())
    finally:
        conn.close()


def get_all_audiobooks() -> list[dict]:
    """Return all audiobooks with chapter counts and progress."""
    conn = _connect()
    try:
        books = conn.execute(
            "SELECT * FROM audiobooks ORDER BY title"
        ).fetchall()

        result = []
        for book in books:
            book_dict = dict(book)
            # Get chapter count
            row = conn.execute(
                "SELECT COUNT(*) as cnt FROM audiobook_chapters WHERE audiobook_id = ?",
                (book["id"],)
            ).fetchone()
            book_dict["chapter_count"] = row["cnt"]

            # Get total transcribed chapters
            row = conn.execute(
                """SELECT COUNT(*) as cnt FROM audiobook_chapters
                   WHERE audiobook_id = ? AND has_transcription = 1""",
                (book["id"],)
            ).fetchone()
            book_dict["transcribed_count"] = row["cnt"]

            # Overall listened percentage: sum of listened ms per chapter over
            # total chapter duration. Uses the per-chapter progress table.
            listened = conn.execute(
                """SELECT COALESCE(SUM(
                       CASE WHEN p.completed = 1 THEN ch.duration_ms
                            ELSE MIN(p.position_ms, ch.duration_ms) END
                     ), 0) AS listened_ms,
                       COALESCE(SUM(ch.duration_ms), 0) AS total_ms
                   FROM audiobook_chapters ch
                   LEFT JOIN audiobook_chapter_progress p
                     ON p.audiobook_id = ch.audiobook_id
                    AND p.chapter_num = ch.chapter_num
                   WHERE ch.audiobook_id = ?""",
                (book["id"],)
            ).fetchone()
            total_ms = int(listened["total_ms"] or 0)
            book_dict["progress_pct"] = (
                round(int(listened["listened_ms"] or 0) * 100.0 / total_ms, 1)
                if total_ms > 0 else 0.0
            )

            result.append(book_dict)
        return result
    finally:
        conn.close()


def get_audiobook(book_id: int) -> dict | None:
    """Return a single audiobook with its chapters."""
    conn = _connect()
    try:
        book = conn.execute(
            "SELECT * FROM audiobooks WHERE id = ?", (book_id,)
        ).fetchone()
        if not book:
            return None

        book_dict = dict(book)
        chapters = conn.execute(
            """SELECT * FROM audiobook_chapters
               WHERE audiobook_id = ? ORDER BY chapter_num""",
            (book_id,)
        ).fetchall()

        # Attach per-chapter progress (chapter-relative position + completed)
        progress = conn.execute(
            """SELECT chapter_num, position_ms, completed
               FROM audiobook_chapter_progress WHERE audiobook_id = ?""",
            (book_id,)
        ).fetchall()
        progress_map = {
            int(p["chapter_num"]): p for p in progress
        }

        chapter_list = []
        for ch in chapters:
            ch_dict = dict(ch)
            p = progress_map.get(int(ch["chapter_num"]))
            ch_dict["progress_ms"] = int(p["position_ms"]) if p else 0
            ch_dict["progress_completed"] = bool(p and p["completed"])
            chapter_list.append(ch_dict)
        book_dict["chapters"] = chapter_list
        return book_dict
    finally:
        conn.close()


def get_audiobook_by_chapter_path(file_path: str) -> dict | None:
    """Return the audiobook (title, author, narrator, cover_art) plus the
    matching chapter title for a chapter file path.

    Used by the MPRIS service to show the book cover/title while an
    audiobook chapter is playing."""
    if not file_path:
        return None
    resolved = str(Path(file_path).resolve())
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT id, audiobook_id, title AS chapter_title, chapter_num "
            "FROM audiobook_chapters WHERE file_path = ? OR file_path = ?",
            (file_path, resolved),
        ).fetchone()
        if not row:
            return None
        book = conn.execute(
            "SELECT id, title, author, narrator, cover_art FROM audiobooks WHERE id = ?",
            (row["audiobook_id"],),
        ).fetchone()
        if not book:
            return None
        result = dict(book)
        result["chapter_title"] = row["chapter_title"] or ""
        return result
    finally:
        conn.close()


def save_wiki_description(book_id: int, text: str, url: str) -> bool:
    """Save Wikipedia description text for a book."""
    conn = _connect()
    try:
        conn.execute(
            "UPDATE audiobooks SET wiki_description = ?, wiki_description_url = ? WHERE id = ?",
            (text, url, book_id)
        )
        conn.commit()
        return True
    finally:
        conn.close()


def update_audiobook(book_id: int, title: str = None, author: str = None,
                     series: str = None, book_number: float = None,
                     description: str = None, cover_art: str = None) -> bool:
    """Update audiobook metadata fields."""
    conn = _connect()
    try:
        updates = []
        params = []
        if title is not None:
            updates.append("title = ?")
            params.append(title)
        if author is not None:
            updates.append("author = ?")
            params.append(author)
        if series is not None:
            updates.append("series = ?")
            params.append(series)
        if book_number is not None:
            updates.append("book_number = ?")
            params.append(book_number)
        if description is not None:
            updates.append("description = ?")
            params.append(description)
        if cover_art is not None and cover_art != '':
            updates.append("cover_art = ?")
            params.append(cover_art)
        if not updates:
            return False
        params.append(book_id)
        conn.execute(
            f"UPDATE audiobooks SET {', '.join(updates)} WHERE id = ?",
            params
        )
        conn.commit()
        return True
    finally:
        conn.close()


def delete_audiobook(book_id: int) -> bool:
    """Delete an audiobook and its chapters/transcriptions."""
    conn = _connect()
    try:
        # Transcriptions are deleted via CASCADE
        conn.execute("DELETE FROM audiobook_chapters WHERE audiobook_id = ?",
                     (book_id,))
        conn.execute("DELETE FROM audiobooks WHERE id = ?", (book_id,))
        conn.commit()
        return True
    finally:
        conn.close()


def remove_folder_audiobooks(folder_path: str) -> int:
    """Delete all audiobooks whose folder_path starts with the given path."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT id FROM audiobooks WHERE folder_path = ? OR folder_path LIKE ? || '/%'",
            (folder_path, folder_path)
        ).fetchall()
        for row in rows:
            delete_audiobook(row["id"])
        return len(rows)
    finally:
        conn.close()


def get_chapter_transcription(chapter_id: int) -> dict | None:
    """Return transcription for a chapter."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT * FROM audiobook_transcriptions WHERE chapter_id = ?",
            (chapter_id,)
        ).fetchone()
        return dict(row) if row else None
    finally:
        conn.close()


def save_chapter_transcription(chapter_id: int, content: str,
                               source: str = "asr") -> bool:
    """Save or update transcription for a chapter."""
    conn = _connect()
    try:
        conn.execute(
            """INSERT INTO audiobook_transcriptions (chapter_id, content, source)
               VALUES (?, ?, ?)
               ON CONFLICT(chapter_id) DO UPDATE SET
               content=excluded.content, source=excluded.source,
               updated_at=datetime('now')""",
            (chapter_id, content, source)
        )
        conn.execute(
            "UPDATE audiobook_chapters SET has_transcription = 1 WHERE id = ?",
            (chapter_id,)
        )
        conn.commit()
        return True
    finally:
        conn.close()


def fetch_cover_art_online(book_id: int) -> str:
    """Search online for audiobook cover art and save to the book's folder.

    Returns the path to the saved cover art, or empty string if not found.
    """
    conn = _connect()
    try:
        book = conn.execute(
            "SELECT * FROM audiobooks WHERE id = ?", (book_id,)
        ).fetchone()
        if not book:
            return ""
        book_dict = dict(book)
    finally:
        conn.close()

    # Skip if already has cover art
    if book_dict.get("cover_art"):
        return book_dict["cover_art"]

    title = book_dict.get("title", "")
    author = book_dict.get("author", "")
    folder_path = book_dict.get("folder_path", "")

    if not title or not folder_path:
        return ""

    book_dir = Path(folder_path)
    if not book_dir.is_dir():
        return ""

    # Search DuckDuckGo for book cover
    query = f"{title} {author} book cover"
    try:
        from app.metadata import search_images
        results = search_images(query, max_results=10)
    except Exception as e:
        logger.warning("[AudiobookScanner] Image search failed: %s", e)
        results = []

    if not results:
        return ""

    # Try to download the first result
    for result in results:
        url = result.get("url", "")
        if not url:
            continue
        try:
            dest = book_dir / "cover.jpg"
            req = urllib.request.Request(url, headers={
                "User-Agent": "Aria/2.1",
                "Connection": "close"
            })
            with urllib.request.urlopen(req, timeout=15) as resp:
                ct = resp.headers.get("Content-Type", "")
                if resp.status == 200 and ("image" in ct or "octet-stream" in ct):
                    dest.write_bytes(resp.read())
                    # Update database
                    conn = _connect()
                    try:
                        conn.execute(
                            "UPDATE audiobooks SET cover_art = ? WHERE id = ?",
                            (str(dest), book_id)
                        )
                        conn.commit()
                    finally:
                        conn.close()
                    logger.info("[AudiobookScanner] Cover art saved: %s", dest)
                    return str(dest)
        except Exception as e:
            logger.warning("[AudiobookScanner] Download failed for %s: %s", url, e)
            continue

    return ""


def download_cover_from_url(book_id: int, url: str) -> str:
    """Download a cover image from a URL and save it to the audiobook's folder as cover.jpg.

    Returns the saved file path, or empty string on failure.
    """
    if not url:
        return ""

    conn = _connect()
    try:
        book = conn.execute(
            "SELECT folder_path FROM audiobooks WHERE id = ?", (book_id,)
        ).fetchone()
        if not book:
            return ""
        folder_path = book["folder_path"]
    finally:
        conn.close()

    if not folder_path:
        return ""

    book_dir = Path(folder_path)
    if not book_dir.is_dir():
        return ""

    try:
        dest = book_dir / "cover.jpg"
        req = urllib.request.Request(url, headers={
            "User-Agent": "Aria/2.1",
            "Connection": "close"
        })
        with urllib.request.urlopen(req, timeout=15) as resp:
            ct = resp.headers.get("Content-Type", "")
            if resp.status == 200 and ("image" in ct or "octet-stream" in ct):
                dest.write_bytes(resp.read())
                logger.info("[AudiobookScanner] Cover downloaded from URL: %s", dest)
                return str(dest)
    except Exception as e:
        logger.warning("[AudiobookScanner] Download from URL failed for %s: %s", url, e)

    return ""


def write_audiobook_metadata(book_id: int) -> dict:
    """Write audiobook-level metadata into each chapter's audio file via ffmpeg.

    Returns a dict with keys: written (int), skipped (int), errors (list of str).
    """
    result: dict = {"written": 0, "skipped": 0, "errors": []}
    conn = _connect()
    try:
        book = conn.execute(
            "SELECT * FROM audiobooks WHERE id = ?", (book_id,)
        ).fetchone()
        if not book:
            return result
        book = dict(book)
        chapters = conn.execute(
            "SELECT * FROM audiobook_chapters WHERE audiobook_id = ? ORDER BY chapter_num",
            (book_id,)
        ).fetchall()
    finally:
        conn.close()

    if not chapters:
        return result

    title = book.get("title", "") or ""
    author = book.get("author", "") or ""
    series = book.get("series", "") or ""
    cover = book.get("cover_art", "") or ""
    total = len(chapters)

    from app.metadata import write_metadata_to_file

    for ch in chapters:
        ch_dict = dict(ch)
        file_path = ch_dict.get("file_path", "")
        if not file_path or not Path(file_path).is_file():
            result["skipped"] += 1
            continue

        meta = {
            "title": title,
            "artist": author,
            "album": series or title,
            "genre": "Audiobook",
            "year": None,
            "track_num": ch_dict.get("chapter_num"),
            "bpm": None,
            "key_signature": None,
            "other_tags": f"series={series}" if series else "",
        }
        try:
            ok = write_metadata_to_file(file_path, meta, "all", cover)
            if ok:
                result["written"] += 1
            else:
                result["skipped"] += 1
        except Exception as e:
            result["errors"].append(f"{file_path}: {e}")
            result["skipped"] += 1

    return result


# ── Bookmark CRUD ────────────────────────────────────────────────────────

def save_bookmark(audiobook_id: int, file_index: int, para_id: str,
                  name: str = '', notes: str = '', sort_order: int = 0) -> int:
    """Save a bookmark. Returns the bookmark ID."""
    conn = _connect()
    try:
        # Auto-assign sort_order if not provided
        if sort_order <= 0:
            row = conn.execute(
                "SELECT MAX(sort_order) as mx FROM audiobook_bookmarks WHERE audiobook_id = ? AND file_index = ?",
                (audiobook_id, file_index)
            ).fetchone()
            sort_order = (row["mx"] or 0) + 1

        cursor = conn.execute(
            """INSERT INTO audiobook_bookmarks (audiobook_id, file_index, para_id, name, notes, sort_order)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (audiobook_id, file_index, para_id, name, notes, sort_order)
        )
        conn.commit()
        return cursor.lastrowid
    finally:
        conn.close()


def get_bookmarks(audiobook_id: int, file_index: int) -> list[dict]:
    """Get all bookmarks for an audiobook and file index, sorted by sort_order."""
    conn = _connect()
    try:
        rows = conn.execute(
            """SELECT id, para_id, name, notes, sort_order, created_at
               FROM audiobook_bookmarks
               WHERE audiobook_id = ? AND file_index = ?
               ORDER BY sort_order""",
            (audiobook_id, file_index)
        ).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def update_bookmark_notes(bookmark_id: int, name: str, notes: str) -> None:
    """Update the name and notes for a bookmark."""
    conn = _connect()
    try:
        conn.execute(
            "UPDATE audiobook_bookmarks SET name = ?, notes = ? WHERE id = ?",
            (name, notes, bookmark_id)
        )
        conn.commit()
    finally:
        conn.close()


def delete_bookmark(bookmark_id: int) -> None:
    """Delete a bookmark by ID."""
    conn = _connect()
    try:
        conn.execute("DELETE FROM audiobook_bookmarks WHERE id = ?", (bookmark_id,))
        conn.commit()
    finally:
        conn.close()


def clear_bookmarks(audiobook_id: int, file_index: int) -> None:
    """Clear all bookmarks for an audiobook and file index."""
    conn = _connect()
    try:
        conn.execute(
            "DELETE FROM audiobook_bookmarks WHERE audiobook_id = ? AND file_index = ?",
            (audiobook_id, file_index)
        )
        conn.commit()
    finally:
        conn.close()


def clear_bookmarks(audiobook_id: int, file_index: int) -> None:

    title = book_dict.get("title", "")
    author = book_dict.get("author", "")
    folder_path = book_dict.get("folder_path", "")

    if not title or not folder_path:
        return ""

    book_dir = Path(folder_path)
    if not book_dir.is_dir():
        return ""

    # Search DuckDuckGo for book cover
    query = f"{title} {author} book cover"
    try:
        from app.metadata import search_images
        results = search_images(query, max_results=10)
    except Exception as e:
        logger.warning("[AudiobookScanner] Image search failed: %s", e)
        results = []

    if not results:
        return ""

    # Try to download the first result
    for result in results:
        url = result.get("url", "")
        if not url:
            continue
        try:
            dest = book_dir / "cover.jpg"
            req = urllib.request.Request(url, headers={
                "User-Agent": "Aria/2.1",
                "Connection": "close"
            })
            with urllib.request.urlopen(req, timeout=15) as resp:
                ct = resp.headers.get("Content-Type", "")
                if resp.status == 200 and ("image" in ct or "octet-stream" in ct):
                    dest.write_bytes(resp.read())
                    # Update database
                    conn = _connect()
                    try:
                        conn.execute(
                            "UPDATE audiobooks SET cover_art = ? WHERE id = ?",
                            (str(dest), book_id)
                        )
                        conn.commit()
                    finally:
                        conn.close()
                    logger.info("[AudiobookScanner] Cover art saved: %s", dest)
                    return str(dest)
        except Exception as e:
            logger.warning("[AudiobookScanner] Download failed for %s: %s", url, e)
            continue

    return ""
