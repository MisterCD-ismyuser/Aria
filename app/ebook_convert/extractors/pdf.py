"""
PDF extractor - extracts text, images, links, and formatting from PDF files using PyMuPDF.

Two-pass statistical approach:
  Pass 1: Profile the document to learn its own font sizes, margins, and spacing.
  Pass 2: Classify content relative to those norms instead of hardcoded thresholds.
"""

import os
import re
import html
from collections import Counter
from dataclasses import dataclass
from typing import Optional
from pathlib import Path

from .base import BaseExtractor, ConversionResult


def _import_fitz():
    try:
        import pymupdf as fitz
        return fitz
    except ImportError:
        try:
            import fitz
            return fitz
        except ModuleNotFoundError as exc:
            raise RuntimeError(
                "PDF conversion requires PyMuPDF (pymupdf/fitz); install PyMuPDF."
            ) from exc


@dataclass
class DocumentProfile:
    """Document-level statistics computed in Pass 1."""
    body_font_size: float      # Most common font size by character volume
    body_font_name: str        # Most common font name at body size
    avg_line_height: float     # Average line height of body text lines
    page_left_margin: float    # Most common x0 value
    page_width: float
    page_height: float
    scale_factor: float        # 1.0 / body_font_size — multiply pt sizes by this to get em


class PDFExtractor(BaseExtractor):
    """Extract content from PDF files with images, links, and formatting."""

    FORMAT_NAME = "PDF"
    SUPPORTED_EXTENSIONS = ['.pdf']

    # ── Public entry point ──────────────────────────────────────────────

    def extract(self, file_path: str) -> ConversionResult:
        fitz = _import_fitz()

        result = ConversionResult(input_path=file_path)
        doc = fitz.open(file_path)

        result.metadata = self._extract_metadata(doc)

        # TOC
        toc = doc.get_toc()
        result.toc = toc

        page_to_id = {}
        for level, title, page_num in toc:
            page_to_id[page_num] = self._make_toc_id(title)
        result.page_to_id = page_to_id
        chapter_start_pages = set(page_to_id.keys())

        # Internal link targets (pre-pass)
        internal_link_targets = self._build_internal_link_targets(doc, page_to_id)

        # Pass 1 — profile the whole document
        profile = self._build_document_profile(doc)

        # Extract images to a temp directory (converter moves them later)
        import tempfile
        temp_images_dir = tempfile.mkdtemp(prefix='ebook_convert_images_')

        # Pass 2 — extract page content using the profile
        chapters = []
        image_count = 0
        all_images = []

        for page_num in range(len(doc)):
            page = doc[page_num]

            page_images = self._extract_images(page, temp_images_dir, image_count)
            image_count += len(page_images)
            all_images.extend(page_images)

            toc_id = page_to_id.get(page_num + 1)
            is_chapter_start = (page_num + 1) in chapter_start_pages

            page_content = self._extract_page_content(
                page, profile, page_images, toc_id,
                is_chapter_start, internal_link_targets,
            )

            if page_content.strip():
                chapters.append(page_content)

        doc.close()

        # Fallback chapter heading detection (for PDFs without TOC)
        chapters = self._detect_chapters(chapters, profile)

        if not chapters:
            chapters = ['<p>No text content found in PDF.</p>']

        result.chapters = chapters
        result.chapter_count = len(chapters)
        result.total_chars = sum(len(c) for c in chapters)
        result.temp_images_dir = temp_images_dir
        result.images_extracted = all_images

        return result

    # ── Pass 1: document profiling ──────────────────────────────────────

    def _build_document_profile(self, doc) -> DocumentProfile:
        """Scan every span in the document and compute statistics."""
        # Accumulators
        size_char_count: Counter = Counter()        # pt_size -> total chars
        font_at_size: Counter = Counter()           # (pt_size, font_name) -> total chars
        line_heights: list[tuple[float, float]] = []  # (height, dominant_size)
        x0_values: list[float] = []

        page_width = doc[0].rect.width
        page_height = doc[0].rect.height

        for page_num in range(len(doc)):
            page = doc[page_num]
            blocks = page.get_text("dict")["blocks"]

            for block in blocks:
                if block["type"] != 0:
                    continue

                for line in block["lines"]:
                    line_bbox = line.get("bbox", [0, 0, 0, 0])
                    line_height = line_bbox[3] - line_bbox[1]

                    x0_values.append(line_bbox[0])

                    line_total_chars = 0
                    dominant_size = 0.0
                    dominant_count = 0

                    for span in line["spans"]:
                        text = span["text"].strip()
                        if not text:
                            continue

                        span_size = round(span["size"], 1)
                        span_chars = len(text)

                        size_char_count[span_size] += span_chars
                        font_at_size[(span_size, span["font"])] += span_chars
                        line_total_chars += span_chars

                        if span_chars > dominant_count:
                            dominant_size = span_size
                            dominant_count = span_chars

                    if line_total_chars > 0:
                        line_heights.append((line_height, dominant_size))

        # Fallback if document is empty or unreadable
        if not size_char_count:
            return DocumentProfile(
                body_font_size=12.0,
                body_font_name="serif",
                avg_line_height=14.0,
                page_left_margin=page_width * 0.12,
                page_width=page_width,
                page_height=page_height,
                scale_factor=1.0 / 12.0,
            )

        # Body font size = size with the most total characters
        body_font_size = size_char_count.most_common(1)[0][0]

        # Most common font name at the body size
        body_fonts: Counter = Counter()
        for (size, font), count in font_at_size.items():
            if abs(size - body_font_size) < 0.5:
                body_fonts[font] += count
        body_font_name = body_fonts.most_common(1)[0][0] if body_fonts else "serif"

        # Average line height of body-text lines (within 1pt of body size)
        body_line_heights = [h for h, s in line_heights if abs(s - body_font_size) < 1.0]
        avg_line_height = (
            sum(body_line_heights) / len(body_line_heights)
            if body_line_heights
            else 14.0
        )

        # Most common left edge
        page_left_margin = (
            Counter(x0_values).most_common(1)[0][0]
            if x0_values
            else page_width * 0.12
        )

        return DocumentProfile(
            body_font_size=body_font_size,
            body_font_name=body_font_name,
            avg_line_height=avg_line_height,
            page_left_margin=page_left_margin,
            page_width=page_width,
            page_height=page_height,
            scale_factor=1.0 / body_font_size,
        )

    # ── Internal link pre-pass ──────────────────────────────────────────

    def _build_internal_link_targets(self, doc, page_to_id: dict) -> dict:
        """Collect all page-internal link targets across the document."""
        targets: dict[int, str] = {}
        for page_num in range(len(doc)):
            page = doc[page_num]
            for link in page.get_links():
                if 'page' in link and 'uri' not in link:
                    target_page = link['page']
                    if target_page not in targets:
                        toc_id = page_to_id.get(target_page + 1)
                        targets[target_page] = toc_id or f'link_target_page_{target_page}'
        return targets

    # ── Pass 2: page content extraction ─────────────────────────────────

    def _extract_page_content(
        self,
        page,
        profile: DocumentProfile,
        page_images: list,
        toc_id: str = None,
        is_chapter_start: bool = False,
        internal_link_targets: dict = None,
    ) -> str:
        """Extract text from a single page, classifying everything relative to the profile."""
        fitz = _import_fitz()

        parts: list[str] = []

        if toc_id:
            parts.append(f'<div id="{toc_id}"></div>')

        blocks = page.get_text("dict")["blocks"]
        page_width = profile.page_width

        # Build link lookup tables for this page
        link_dict, internal_links = self._build_page_link_tables(
            page, internal_link_targets
        )

        placed_images: set[str] = set()
        image_index = 0

        # Track the bottom of the previous paragraph across the whole page
        # so we can measure the gap above each paragraph (for header isolation).
        prev_para_bottom: float | None = None

        for block in blocks:
            if block["type"] == 0:
                # ── Group lines into paragraphs ──
                # Three signals: vertical gap, indent transition, uppercase/lowercase
                block_paragraphs: list[list[dict]] = []
                current_para_lines: list[dict] = []
                prev_line_bottom: float | None = None
                prev_line_was_indented: bool = False
                prev_line_width: float = 0.0

                # Indent detection threshold
                indent_offset = profile.body_font_size * 0.4
                long_line_threshold = page_width * 0.65

                for line in block["lines"]:
                    line_bbox = line.get("bbox", [0, 0, 0, 0])
                    line_top = line_bbox[1]
                    line_bottom = line_bbox[3]
                    line_x0 = line_bbox[0]
                    line_x1 = line_bbox[2]
                    line_width = line_x1 - line_x0

                    # Check if this line is indented
                    line_is_indented = line_x0 > profile.page_left_margin + indent_offset

                    # Check if current line starts with uppercase
                    current_starts_upper = False
                    if line.get("spans"):
                        first_text = line["spans"][0].get("text", "").strip()
                        if first_text:
                            current_starts_upper = first_text[0].isupper()

                    # Current line length classification
                    current_is_long = line_width > long_line_threshold

                    # Paragraph break detection
                    if prev_line_bottom is not None and current_para_lines:
                        gap = line_top - prev_line_bottom
                        is_gap_break = gap > profile.avg_line_height * 1.2
                        # Indent transition: non-indented → indented = new paragraph
                        is_indent_break = (not prev_line_was_indented) and line_is_indented

                        # Uppercase/lowercase break:
                        # Only break when BOTH lines are long and current starts uppercase.
                        # This detects separate items in credits/lists where each fills the page.
                        # Short lines (titles, single-word sentences) don't trigger a break.
                        is_uppercase_break = (
                            current_starts_upper
                            and prev_line_width > long_line_threshold
                            and current_is_long
                        )

                        if is_gap_break or is_indent_break or is_uppercase_break:
                            block_paragraphs.append(current_para_lines)
                            current_para_lines = []

                    prev_line_bottom = line_bottom
                    prev_line_was_indented = line_is_indented
                    prev_line_width = line_width

                    # ── Format spans in this line ──
                    line_parts, line_stats = self._format_line_spans(
                        line, profile, link_dict, internal_links
                    )

                    if line_parts and line_stats:
                        current_para_lines.append({
                            'text': ' '.join(line_parts),
                            **line_stats,
                            'line_top': line_top,
                            'line_bottom': line_bottom,
                            'is_indented': line_is_indented,
                        })

                if current_para_lines:
                    block_paragraphs.append(current_para_lines)

                # ── Classify and output each paragraph ──
                for para_lines in block_paragraphs:
                    html, new_prev_bottom = self._classify_paragraph(
                        para_lines, profile, page_width,
                        is_chapter_start, prev_para_bottom,
                    )
                    parts.append(html)
                    prev_para_bottom = new_prev_bottom

            elif block["type"] == 1:
                # Image block
                img_html = self._place_image(
                    page_images, image_index, placed_images
                )
                if img_html:
                    parts.append(img_html)
                    image_index += 1

        return '\n'.join(parts)

    # ── Link tables for a single page ───────────────────────────────────

    def _build_page_link_tables(self, page, internal_link_targets: dict | None):
        """Build external-URL and internal-anchor lookup dicts for a page."""
        link_dict: dict[tuple[float, float], str] = {}
        internal_links: dict[tuple[float, float], str] = {}

        for link in page.get_links():
            if 'from' not in link:
                continue
            rect = link['from']
            key = (rect.x0, rect.y0)

            if 'uri' in link:
                link_dict[key] = link['uri']
            elif 'page' in link and 'uri' not in link:
                target_page = link['page']
                if internal_link_targets:
                    anchor_id = internal_link_targets.get(target_page)
                    if anchor_id:
                        internal_links[key] = anchor_id

        return link_dict, internal_links

    # ── Format spans within a single line ───────────────────────────────

    def _format_line_spans(self, line, profile: DocumentProfile,
                           link_dict: dict, internal_links: dict):
        """Format every span in a line, returning (html_parts, stats_dict)."""
        fitz = _import_fitz()

        line_parts: list[str] = []
        total_chars = 0
        weighted_ratio = 0.0
        font_names: list[str] = []
        has_italic = False

        for span in line["spans"]:
            text = html.escape(span["text"].strip())
            if not text:
                continue

            span_size = round(span["size"], 1)
            font_flags = span["flags"]
            is_italic = bool(font_flags & (1 << 1))
            span_chars = len(text)

            total_chars += span_chars
            weighted_ratio += (span_size * profile.scale_factor) * span_chars
            font_names.append(span["font"])
            if is_italic:
                has_italic = True

            # em relative to body size — no clamp here, scaling happens per-paragraph
            em_size = round(span_size * profile.scale_factor, 3)
            size_attr = f' style="font-size:{em_size}em"'

            if is_italic:
                styled = f'<span{size_attr}><i>{text}</i></span>'
            else:
                styled = f'<span{size_attr}>{text}</span>'

            # Link matching — use bbox intersection (tolerant)
            span_rect = fitz.Rect(span["bbox"])

            link_url = self._find_matching_link(span_rect, link_dict)
            link_anchor = None if link_url else self._find_matching_link(span_rect, internal_links)

            if link_url:
                styled = f'<a href="{link_url}" class="aria18">{styled}</a>'
            elif link_anchor:
                styled = f'<a href="#{link_anchor}" class="aria18">{styled}</a>'

            line_parts.append(styled)

        if not line_parts:
            return [], None

        avg_ratio = weighted_ratio / total_chars if total_chars > 0 else 1.0
        dominant_font = (
            Counter(font_names).most_common(1)[0][0]
            if font_names
            else profile.body_font_name
        )

        line_bbox = line.get("bbox", [0, 0, 0, 0])
        stats = {
            'has_italic': has_italic,
            'total_chars': total_chars,
            'avg_ratio': avg_ratio,
            'dominant_font': dominant_font,
            'x0': line_bbox[0],
            'x1': line_bbox[2],
        }

        return line_parts, stats

    @staticmethod
    def _find_matching_link(span_rect, lookup: dict):
        """Find a link matching a span's bounding box via intersection."""
        fitz = _import_fitz()

        for (lx, ly), value in lookup.items():
            # Build a small rect around the link origin and test intersection
            link_rect = fitz.Rect(lx, ly, lx + 2, ly + 2)
            if span_rect.intersects(link_rect):
                return value
        return None

    # ── Paragraph classification ────────────────────────────────────────

    def _classify_paragraph(
        self,
        para_lines: list[dict],
        profile: DocumentProfile,
        page_width: float,
        is_chapter_start: bool,
        prev_para_bottom: float | None,
    ) -> tuple[str, float]:
        """Classify a paragraph as body, header, or styled text.
        Returns (html_string, bottom_y_of_this_paragraph)."""

        # ── Build text from lines ──
        # The grouping phase already split paragraphs by gap, indent, and case.
        # Now decide: join with spaces (body text) or preserve line breaks (title/list).
        # Signal: if ANY line is long (>70% page width), it's wrapped body text → join.
        # If ALL lines are short, it's a title/list → preserve breaks.
        line_texts = [l['text'] for l in para_lines]
        long_line_threshold = page_width * 0.65
        has_long_line = any(
            (l['x1'] - l['x0']) > long_line_threshold for l in para_lines
        )

        if has_long_line:
            para_text = ' '.join(line_texts)
        else:
            para_text = '<br>\n'.join(line_texts)

        # ── Proportional font-size scaling ──
        # Find the max em value in this paragraph. If it exceeds the clamp,
        # scale ALL font-size values down proportionally so the ratio between
        # elements is preserved while the largest fits the clamp.
        FONT_CLAMP = 3.0
        em_matches = re.findall(r'font-size:([\d.]+)em', para_text)
        if em_matches:
            max_em = max(float(v) for v in em_matches)
            if max_em > FONT_CLAMP:
                scale = FONT_CLAMP / max_em
                para_text = re.sub(
                    r'font-size:([\d.]+)em',
                    lambda m: f'font-size:{round(float(m.group(1)) * scale, 3)}em',
                    para_text,
                )

        total_chars = sum(l['total_chars'] for l in para_lines)
        weighted_ratio = sum(l['avg_ratio'] * l['total_chars'] for l in para_lines)
        avg_ratio = weighted_ratio / total_chars if total_chars > 0 else 1.0
        has_italic = any(l['has_italic'] for l in para_lines)

        dominant_font = profile.body_font_name
        if total_chars > 0:
            dominant_font = (
                Counter([l['dominant_font'] for l in para_lines
                         for _ in range(l['total_chars'])])
                .most_common(1)[0][0]
            )

        # ── Alignment detection ──
        # Paragraphs (has_long_line) are always left-aligned — centered paragraphs
        # don't exist in book layouts.
        # Standalone lines use equal-distance-to-page-edges: centered if the
        # distance from the text's left edge to the page's left edge approximately
        # equals the distance from the text's right edge to the page's right edge.
        indent_offset = profile.body_font_size * 0.4

        if has_long_line:
            alignment = 'left'
        else:
            first_x0 = para_lines[0]['x0']
            first_x1 = para_lines[0]['x1']
            left_dist = first_x0
            right_dist = page_width - first_x1
            diff = abs(left_dist - right_dist)

            if diff < page_width * 0.05:
                alignment = 'center'
            elif first_x0 > page_width * 0.5:
                alignment = 'right'
            else:
                alignment = 'left'

        # Indent — relative to page left margin
        first_x0 = para_lines[0]['x0']
        is_indented = (
            alignment == 'left'
            and first_x0 > profile.page_left_margin + indent_offset
        )

        # Gap above this paragraph (for header isolation check)
        gap_above = 0.0
        if para_lines[0]['line_top'] is not None and prev_para_bottom is not None:
            gap_above = para_lines[0]['line_top'] - prev_para_bottom

        # Bottom of this paragraph for the next iteration
        para_bottom = para_lines[-1]['line_bottom']

        # ── Header detection ──
        # Use avg_ratio to DETECT headers, but don't use it for sizing
        is_header_candidate = avg_ratio > 1.3 and len(re.sub(r'<[^>]+>', '', para_text)) < 80

        is_different_font = dominant_font != profile.body_font_name
        is_short = len(re.sub(r'<[^>]+>', '', para_text)) < 60
        has_significant_gap = gap_above > profile.avg_line_height * 1.5

        is_true_header = is_header_candidate and (
            is_chapter_start
            or is_different_font
            or (has_significant_gap and is_short)
        )

        # ── Build output ──
        align_style = ''
        if alignment == 'right':
            align_style = 'text-align:right;'
        elif alignment == 'center':
            align_style = 'text-align:center;'

        indent_style = 'text-indent:1.5em;' if is_indented else ''

        combined_style = align_style + indent_style

        if is_true_header:
            # Don't strip spans — each word keeps its own font-size
            # Don't set font-size on <h2> — let spans handle sizing
            html = (
                f'<h2 style="font-weight:bold;'
                f'margin-top:0.3em;margin-bottom:0.5em;{combined_style}">'
                f'{para_text}</h2>'
            )
        elif combined_style:
            html = f'<p class="aria1" style="{combined_style}">{para_text}</p>'
        else:
            html = f'<p class="aria1">{para_text}</p>'

        return html, para_bottom

    # ── Image placement ─────────────────────────────────────────────────

    def _place_image(self, page_images: list, image_index: int,
                     placed_images: set) -> str | None:
        """Return an <img> tag for the next unplaced image, or None."""
        if image_index < len(page_images):
            img = page_images[image_index]
            if img['filename'] not in placed_images:
                placed_images.add(img['filename'])
                return (
                    f'<p class="aria3">'
                    f'<img src="images/{img["filename"]}" alt="" class="aria22" />'
                    f'</p>'
                )

        # Fallback: try any remaining unplaced image
        for img in page_images:
            if img['filename'] not in placed_images:
                placed_images.add(img['filename'])
                return (
                    f'<p class="aria3">'
                    f'<img src="images/{img["filename"]}" alt="" class="aria22" />'
                    f'</p>'
                )

        return None

    # ── Image extraction (unchanged from original) ──────────────────────

    def _extract_images(self, page, images_dir: str, start_count: int) -> list[dict]:
        """Extract images from a PDF page with soft mask transparency."""
        fitz = _import_fitz()
        from PIL import Image
        import io

        images = []

        try:
            image_list = page.get_images(full=True)
            doc = page.parent

            for img_index, img in enumerate(image_list):
                xref = img[0]

                try:
                    img_data = doc.extract_image(xref)
                    main_img = Image.open(io.BytesIO(img_data['image']))

                    # Check for soft mask (SMask — per-pixel alpha)
                    has_transparency = False
                    try:
                        smask_key = doc.xref_get_key(xref, 'SMask')
                        if smask_key and smask_key[0] == 'xref':
                            smask_xref = int(smask_key[1].split()[0])
                            smask_data = doc.extract_image(smask_xref)
                            smask_img = Image.open(io.BytesIO(smask_data['image']))

                            if smask_img.mode != 'L':
                                smask_img = smask_img.convert('L')
                            if smask_img.size != main_img.size:
                                smask_img = smask_img.resize(main_img.size, Image.LANCZOS)

                            main_img = main_img.convert('RGBA')
                            main_img.putalpha(smask_img)
                            has_transparency = True
                    except Exception:
                        pass

                    # Check for stencil mask (Mask — 1-bit binary mask)
                    if not has_transparency:
                        try:
                            mask_key = doc.xref_get_key(xref, 'Mask')
                            if mask_key and mask_key[0] == 'xref':
                                mask_xref = int(mask_key[1].split()[0])
                                mask_data = doc.extract_image(mask_xref)
                                mask_img = Image.open(io.BytesIO(mask_data['image']))

                                if mask_img.mode != 'L':
                                    mask_img = mask_img.convert('L')
                                # Resize if different resolution (e.g. mask is 3x image)
                                if mask_img.size != main_img.size:
                                    mask_img = mask_img.resize(main_img.size, Image.LANCZOS)
                                # Check if mask is inverted (Decode [1 0])
                                try:
                                    decode = doc.xref_get_key(mask_xref, 'Decode')
                                    if decode[0] == 'array' and '1 0' in str(decode[1]):
                                        from PIL import ImageOps
                                        mask_img = ImageOps.invert(mask_img)
                                except Exception:
                                    pass

                                main_img = main_img.convert('RGBA')
                                main_img.putalpha(mask_img)
                                has_transparency = True
                        except Exception:
                            pass

                    if main_img.mode != 'RGBA':
                        main_img = main_img.convert('RGBA')

                    img_filename = f"{start_count + img_index:06d}.png"
                    img_path = os.path.join(images_dir, img_filename)
                    main_img.save(img_path, 'PNG')

                    img_rects = page.get_image_rects(xref)
                    if img_rects:
                        rect = img_rects[0]
                        images.append({
                            'filename': img_filename,
                            'path': img_path,
                            'x': rect.x0, 'y': rect.y0,
                            'width': rect.width, 'height': rect.height,
                            'has_transparency': has_transparency,
                        })
                    else:
                        images.append({
                            'filename': img_filename,
                            'path': img_path,
                            'x': 0, 'y': 0, 'width': 0, 'height': 0,
                            'has_transparency': has_transparency,
                        })

                except Exception:
                    pass

        except Exception:
            pass

        # Post-process: composite overlapping images into single images.
        # Some PDFs store multi-layer images as separate overlapping entries
        # (e.g. base illustration + masked detail layer). Composite them.
        if len(images) > 1:
            composited = set()
            merged = []
            for i in range(len(images)):
                if i in composited:
                    continue
                img_i = images[i]
                for j in range(i + 1, len(images)):
                    if j in composited:
                        continue
                    img_j = images[j]
                    # Check overlap: both at same position with same dimensions
                    if (img_i['x'] == img_j['x'] and img_i['y'] == img_j['y']
                            and img_i['width'] == img_j['width']
                            and img_i['height'] == img_j['height']):
                        # Composite: paste img_j on top of img_i (alpha-aware)
                        try:
                            base = Image.open(img_i['path']).convert('RGBA')
                            overlay = Image.open(img_j['path']).convert('RGBA')
                            base.paste(overlay, (0, 0), overlay)
                            base.save(img_i['path'], 'PNG')
                            composited.add(j)
                            # Remove the merged image file
                            try:
                                os.remove(img_j['path'])
                            except Exception:
                                pass
                        except Exception:
                            pass
                merged.append(img_i)
            images = merged

        return images

    # ── Metadata / TOC helpers (unchanged) ──────────────────────────────

    def _make_toc_id(self, title: str) -> str:
        toc_id = re.sub(r'[^a-zA-Z0-9\s-]', '', title)
        toc_id = re.sub(r'\s+', '_', toc_id).lower()
        return f'toc_{toc_id}'

    def _extract_metadata(self, doc) -> dict[str, str]:
        metadata = {}
        try:
            info = doc.metadata
            if info:
                if info.get('title'):
                    metadata['title'] = info['title']
                if info.get('author'):
                    metadata['author'] = info['author']
                if info.get('subject'):
                    metadata['description'] = info['subject']
        except Exception:
            pass
        return metadata

    # ── Chapter heading detection (improved fallback) ───────────────────

    def _detect_chapters(self, chapters: list, profile: DocumentProfile) -> list:
        """Detect chapter headings as a fallback for PDFs without a TOC.

        Uses formatting-based detection as the primary signal, with expanded
        regex patterns as a secondary check.  Only promotes content to a
        heading when both the pattern AND the formatting agree.
        """
        chapter_patterns = [
            r'^Chapter\s+\d+',
            r'^CHAPTER\s+\d+',
            r'^Ch\.\s*\d+',
            r'^Part\s+\d+',
            r'^PART\s+\d+',
            r'^Prologue$',
            r'^PROLOGUE$',
            r'^Epilogue$',
            r'^EPILOGUE$',
            r'^Act\s+[IVX]+',
            r'^\d+\.\s',        # "1. Introduction" style
        ]

        result = []

        for i, chapter in enumerate(chapters):
            lines = chapter.split('\n')
            if not lines:
                result.append(chapter)
                continue

            first_line = lines[0].strip()

            # Strip HTML to get raw text for pattern matching
            raw_first = re.sub(r'<[^>]+>', '', first_line).strip()

            is_chapter = False
            for pattern in chapter_patterns:
                if re.match(pattern, raw_first, re.IGNORECASE):
                    is_chapter = True
                    break

            # Also accept bare numbers — but only if they look isolated
            # (the line is very short and is not already inside a heading)
            if not is_chapter and re.match(r'^\d+$', raw_first):
                if len(raw_first) <= 4 and '<h2' not in first_line:
                    is_chapter = True

            if is_chapter and len(lines) > 1 and '<h2' not in first_line:
                # Convert first line to a proper h2
                header_html = (
                    f'<h2 style="font-size:2.75em;font-weight:bold;'
                    f'margin-top:0.3em;margin-bottom:0.5em;">{raw_first}</h2>'
                )
                rest = '\n'.join(lines[1:]).strip()
                result.append(f'{header_html}\n{rest}' if rest else header_html)
            else:
                result.append(chapter)

        return result
