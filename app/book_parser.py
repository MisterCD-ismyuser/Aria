"""Book parser — extracts structure from PDFs, EPUBs, and plain text.

Used by the book reader to render pages and align transcription timestamps.
"""

import json
import logging
import os
import re
import subprocess
from pathlib import Path

logger = logging.getLogger(__name__)

# Supported book formats
BOOK_EXTENSIONS = {'.pdf', '.epub', '.txt', '.fb2', '.mobi'}


def detect_book_format(book_path: str) -> str:
    """Detect the format of a book file."""
    ext = Path(book_path).suffix.lower()
    if ext == '.pdf':
        return 'pdf'
    elif ext == '.epub':
        return 'epub'
    elif ext == '.txt':
        return 'txt'
    elif ext == '.fb2':
        return 'fb2'
    elif ext == '.mobi':
        return 'mobi'
    return ''


def find_book_for_audiobook(audiobook_folder: str, title: str = '', file_index: int = -1) -> str | None:
    """Find a book file (PDF, EPUB, etc.) in the audiobook folder.

    When file_index >= 0, returns the book file at that position in the
    sorted list of books (matching by index in the folder).  When file_index
    is negative (default), tries to match the book title against filenames
    first, then falls back to the first alphabetically-sorted book file found.
    """
    folder = Path(audiobook_folder)
    if not folder.is_dir():
        return None

    # Collect all book files
    book_files = [f for f in folder.iterdir()
                  if f.is_file() and f.suffix.lower() in BOOK_EXTENSIONS]
    book_files.sort(key=lambda f: f.name.lower())
    if not book_files:
        return None

    # If file_index is specified, return that exact file
    if file_index >= 0 and file_index < len(book_files):
        return str(book_files[file_index])

    # Try title match first — normalize both for comparison
    if title:
        title_norm = title.lower().replace(' ', '').replace('-', '').replace('_', '')
        for f in book_files:
            name_norm = f.stem.lower().replace(' ', '').replace('-', '').replace('_', '')
            if title_norm in name_norm or name_norm in title_norm:
                return str(f)

    # Fallback: first alphabetically
    return str(book_files[0])


def list_book_files(folder_path: str) -> list[dict]:
    """List all book files in a folder.

    Returns:
        List of dicts with 'path' and 'name' keys.
        Name is the filename without extension.
    """
    folder = Path(folder_path)
    if not folder.is_dir():
        return []

    results = []
    for f in sorted(folder.iterdir(), key=lambda f: f.name.lower()):
        if f.is_file() and f.suffix.lower() in BOOK_EXTENSIONS:
            results.append({
                'path': str(f),
                'name': f.stem,  # filename without extension
            })
    return results


def get_book_info(book_path: str) -> dict | None:
    """Get metadata about a book file."""
    fmt = detect_book_format(book_path)
    if not fmt:
        return None

    path = Path(book_path)
    info = {
        'path': str(path),
        'format': fmt,
        'filename': path.name,
        'size_bytes': path.stat().st_size if path.exists() else 0,
    }

    if fmt == 'pdf':
        info.update(_get_pdf_info(book_path))
    elif fmt == 'epub':
        info.update(_get_epub_info(book_path))
    elif fmt == 'txt':
        info.update(_get_txt_info(book_path))

    return info


def _get_pdf_info(pdf_path: str) -> dict:
    """Get PDF metadata using pdfinfo or ffprobe."""
    info = {'page_count': 0, 'title': '', 'author': ''}

    # Try pdfinfo first
    try:
        result = subprocess.run(
            ['pdfinfo', pdf_path],
            capture_output=True, text=True, timeout=10
        )
        if result.returncode == 0:
            for line in result.stdout.splitlines():
                if line.startswith('Pages:'):
                    info['page_count'] = int(line.split(':')[1].strip())
                elif line.startswith('Title:'):
                    info['title'] = line.split(':', 1)[1].strip()
                elif line.startswith('Author:'):
                    info['author'] = line.split(':', 1)[1].strip()
    except Exception:
        pass

    # Fallback: count pages with PyPDF2 or pikepdf if available
    if info['page_count'] == 0:
        try:
            import PyPDF2
            with open(pdf_path, 'rb') as f:
                reader = PyPDF2.PdfReader(f)
                info['page_count'] = len(reader.pages)
                if reader.metadata:
                    info['title'] = reader.metadata.get('/Title', '')
                    info['author'] = reader.metadata.get('/Author', '')
        except ImportError:
            pass
        except Exception as e:
            logger.warning("[BookParser] PyPDF2 failed: %s", e)

    return info


def _get_epub_info(epub_path: str) -> dict:
    """Get EPUB metadata using python-readability or basic XML parsing."""
    info = {'page_count': 0, 'title': '', 'author': '', 'chapter_count': 0}

    try:
        import zipfile
        with zipfile.ZipFile(epub_path, 'r') as z:
            # Find OPF file for metadata
            for name in z.namelist():
                if name.endswith('.opf'):
                    opf_content = z.read(name).decode('utf-8', errors='ignore')
                    # Extract title
                    title_match = re.search(r'<dc:title[^>]*>([^<]+)</dc:title>', opf_content)
                    if title_match:
                        info['title'] = title_match.group(1)
                    # Extract author
                    author_match = re.search(r'<dc:creator[^>]*>([^<]+)</dc:creator>', opf_content)
                    if author_match:
                        info['author'] = author_match.group(1)
                    break

            # Count XHTML content files (approximate page count)
            xhtml_count = sum(1 for n in z.namelist() if n.endswith('.xhtml') or n.endswith('.html'))
            info['page_count'] = xhtml_count
            info['chapter_count'] = xhtml_count
    except Exception as e:
        logger.warning("[BookParser] EPUB parse failed: %s", e)

    return info


def _get_txt_info(txt_path: str) -> dict:
    """Get plain text file info."""
    info = {'page_count': 0, 'title': '', 'author': ''}

    try:
        with open(txt_path, 'r', encoding='utf-8', errors='ignore') as f:
            content = f.read()
            # Estimate page count (~3000 chars per page)
            info['page_count'] = max(1, len(content) // 3000)
            info['title'] = Path(txt_path).stem
            # First line might be a title
            first_line = content.split('\n')[0].strip()
            if len(first_line) < 100:
                info['title'] = first_line
    except Exception as e:
        logger.warning("[BookParser] TXT parse failed: %s", e)

    return info


def extract_text_from_pdf_page(pdf_path: str, page_num: int) -> str:
    """Extract text content from a single PDF page."""
    try:
        import PyPDF2
        with open(pdf_path, 'rb') as f:
            reader = PyPDF2.PdfReader(f)
            if page_num < len(reader.pages):
                return reader.pages[page_num].extract_text() or ''
    except ImportError:
        pass
    except Exception as e:
        logger.warning("[BookParser] PDF text extraction failed: %s", e)

    return ''


def extract_text_from_pdf(pdf_path: str, max_pages: int = 100) -> list[str]:
    """Extract text from multiple PDF pages. Returns list of page texts."""
    pages = []
    try:
        import PyPDF2
        with open(pdf_path, 'rb') as f:
            reader = PyPDF2.PdfReader(f)
            for i in range(min(len(reader.pages), max_pages)):
                text = reader.pages[i].extract_text() or ''
                pages.append(text)
    except ImportError:
        logger.warning("[BookParser] PyPDF2 not installed")
    except Exception as e:
        logger.warning("[BookParser] PDF extraction failed: %s", e)

    return pages


def extract_text_from_epub(epub_path: str) -> list[str]:
    """Extract text from EPUB chapters. Returns list of chapter texts."""
    chapters = []
    try:
        import zipfile
        with zipfile.ZipFile(epub_path, 'r') as z:
            for name in sorted(z.namelist()):
                if name.endswith('.xhtml') or name.endswith('.html'):
                    try:
                        content = z.read(name).decode('utf-8', errors='ignore')
                        # Strip HTML tags
                        text = re.sub(r'<[^>]+>', ' ', content)
                        text = re.sub(r'\s+', ' ', text).strip()
                        if text:
                            chapters.append(text)
                    except Exception:
                        pass
    except Exception as e:
        logger.warning("[BookParser] EPUB extraction failed: %s", e)

    return chapters


def create_book_from_transcription(
    book_id: int,
    chapters: list[dict],
    transcriptions: dict[int, str]
) -> dict:
    """Create a virtual book structure from transcription text.

    Args:
        book_id: Audiobook ID
        chapters: List of chapter dicts with title, start_ms, duration_ms
        transcriptions: Dict mapping chapter_id to transcription text

    Returns:
        Book structure with pages and chapter boundaries
    """
    pages = []
    page_boundaries = []
    current_page = 1
    words_per_page = 300  # ~300 words per virtual page

    for ch in chapters:
        ch_id = ch.get('id', 0)
        text = transcriptions.get(ch_id, '')
        if not text:
            continue

        words = text.split()
        # Split into pages
        for i in range(0, len(words), words_per_page):
            page_text = ' '.join(words[i:i + words_per_page])
            pages.append({
                'page_num': current_page,
                'text': page_text,
                'chapter_id': ch_id,
                'chapter_title': ch.get('title', ''),
            })
            current_page += 1

        # Record chapter boundary
        page_boundaries.append({
            'chapter_id': ch_id,
            'chapter_title': ch.get('title', ''),
            'start_page': current_page - max(1, len(words) // words_per_page),
            'end_page': current_page - 1,
            'start_ms': ch.get('start_ms', 0),
            'end_ms': ch.get('start_ms', 0) + ch.get('duration_ms', 0),
        })

    return {
        'format': 'transcription',
        'page_count': len(pages),
        'pages': pages,
        'chapter_boundaries': page_boundaries,
    }
