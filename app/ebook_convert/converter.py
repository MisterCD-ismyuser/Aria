"""
Main converter class that dispatches to format-specific extractors.
"""

import os
from pathlib import Path
from typing import Optional

from .extractors.base import BaseExtractor, ConversionResult
from .extractors.epub import EPUBExtractor
from .extractors.pdf import PDFExtractor
from .extractors.docx import DOCXExtractor
from .extractors.txt import TXTExtractor
from .extractors.html import HTMLExtractor
from .extractors.fb2 import FB2Extractor
from .extractors.comic import ComicExtractor


# Map file extensions to extractors
EXTRACTORS: dict[str, type[BaseExtractor]] = {
    # EPUB
    '.epub': EPUBExtractor,
    
    # PDF
    '.pdf': PDFExtractor,
    
    # Microsoft Word
    '.docx': DOCXExtractor,
    '.doc': DOCXExtractor,  # May work for some .doc files
    
    # Plain text
    '.txt': TXTExtractor,
    '.text': TXTExtractor,
    
    # HTML (passthrough)
    '.html': HTMLExtractor,
    '.htm': HTMLExtractor,
    '.xhtml': HTMLExtractor,
    
    # FictionBook
    '.fb2': FB2Extractor,
    
    # Comic archives
    '.cbz': ComicExtractor,
    '.cbr': ComicExtractor,
    '.cb7': ComicExtractor,
    '.cbc': ComicExtractor,
}

# Optional format support
OPTIONAL_EXTRACTORS = {}


def _load_optional_extractors():
    """Try to load optional extractors that have extra dependencies."""
    global OPTIONAL_EXTRACTORS
    
    # MOBI support
    try:
        from .extractors.mobi import MOBIExtractor
        OPTIONAL_EXTRACTORS['.mobi'] = MOBIExtractor
        OPTIONAL_EXTRACTORS['.azw'] = MOBIExtractor
        OPTIONAL_EXTRACTORS['.azw3'] = MOBIExtractor
    except ImportError:
        pass
    
    # RTF support
    try:
        from .extractors.rtf import RTFExtractor
        OPTIONAL_EXTRACTORS['.rtf'] = RTFExtractor
    except ImportError:
        pass


class EbookConverter:
    """
    Convert ebooks to HTML.
    
    Usage:
        converter = EbookConverter()
        converter.convert_file('input.epub', 'output.html')
        
        # Or get HTML as string
        html = converter.convert_to_string('input.epub')
    """
    
    def __init__(self, extract_metadata: bool = True, 
                 include_css: bool = True,
                 merge_chapters: bool = True,
                 alpha_images: bool = True):
        """
        Args:
            extract_metadata: If True, extract book metadata (title, author, etc.)
            include_css: If True, include CSS styles in output
            merge_chapters: If True, merge all chapters into single HTML file
            alpha_images: If True, convert images to have alpha channel (RGBA)
        """
        _load_optional_extractors()
        self.extract_metadata = extract_metadata
        self.include_css = include_css
        self.merge_chapters = merge_chapters
        self.alpha_images = alpha_images
        self._all_extractors = {**EXTRACTORS, **OPTIONAL_EXTRACTORS}
    
    def get_extractor(self, file_path: str) -> Optional[BaseExtractor]:
        """Get the appropriate extractor for a file."""
        ext = Path(file_path).suffix.lower()
        extractor_class = self._all_extractors.get(ext)
        if extractor_class:
            return extractor_class()
        return None
    
    def get_supported_formats(self) -> list[str]:
        """Return list of supported file extensions."""
        return sorted(self._all_extractors.keys())
    
    def can_convert(self, file_path: str) -> bool:
        """Check if we can convert this file."""
        ext = Path(file_path).suffix.lower()
        return ext in self._all_extractors
    
    def convert_file(self, input_path: str, output_path: str) -> ConversionResult:
        """
        Convert an ebook file to HTML.
        
        Args:
            input_path: Path to input ebook file
            output_path: Path to output HTML file
            
        Returns:
            ConversionResult with metadata and stats
        """
        extractor = self.get_extractor(input_path)
        if extractor is None:
            raise ValueError(f"Unsupported format: {Path(input_path).suffix}")
        
        result = extractor.extract(input_path)
        
        # Move extracted images to output directory if present
        if hasattr(result, 'temp_images_dir') and result.temp_images_dir:
            self._move_images_to_output(result, output_path)
        
        # Build HTML output
        html = self._build_html(result)
        
        # Write HTML output
        output_dir = os.path.dirname(output_path) or '.'
        os.makedirs(output_dir, exist_ok=True)
        
        # Process images to add alpha channels if requested
        if self.alpha_images:
            html = self.process_images_in_html(html, output_dir)
        
        with open(output_path, 'w', encoding='utf-8') as f:
            f.write(html)
        
        # Write style.css alongside HTML
        css_path = os.path.join(output_dir, 'style.css')
        with open(css_path, 'w', encoding='utf-8') as f:
            f.write(_default_css())
        
        # If extractor provided CSS, append it to style.css
        if result.css:
            with open(css_path, 'a', encoding='utf-8') as f:
                f.write('\n\n/* Extractor-specific CSS */\n')
                f.write(result.css)
        
        # Cleanup temp directory
        if hasattr(result, 'temp_images_dir') and result.temp_images_dir:
            import shutil
            try:
                shutil.rmtree(result.temp_images_dir)
            except Exception:
                pass
        
        result.output_path = output_path
        return result
    
    def _move_images_to_output(self, result: ConversionResult, output_path: str):
        """Move extracted images from temp directory to output directory."""
        import shutil
        
        output_dir = os.path.dirname(output_path) or '.'
        images_dir = os.path.join(output_dir, 'images')
        os.makedirs(images_dir, exist_ok=True)
        
        # Create a mapping of original paths to new filenames
        self._image_path_map = {}
        
        # Move each image
        for img_info in result.images_extracted:
            src_path = img_info.get('path')
            filename = img_info.get('filename')
            original_path = img_info.get('original_path', '')
            
            if src_path and filename and os.path.exists(src_path):
                dst_path = os.path.join(images_dir, filename)
                try:
                    shutil.copy2(src_path, dst_path)
                    # Update the path in the result
                    img_info['path'] = dst_path
                    img_info['relative_path'] = f'images/{filename}'
                    # Store mapping for HTML path updates
                    if original_path:
                        self._image_path_map[original_path] = f'images/{filename}'
                except Exception:
                    pass
    
    def convert_to_string(self, input_path: str) -> str:
        """
        Convert an ebook and return HTML as string.
        
        Args:
            input_path: Path to input ebook file
            
        Returns:
            HTML content as string
        """
        extractor = self.get_extractor(input_path)
        if extractor is None:
            raise ValueError(f"Unsupported format: {Path(input_path).suffix}")
        
        result = extractor.extract(input_path)
        return self._build_html(result)
    
    def _build_html(self, result: ConversionResult) -> str:
        """Build complete HTML document in calibre-compatible format."""
        parts = []
        
        # HTML head matching calibre output structure
        parts.append('<html><head>')
        parts.append('<meta http-equiv="Content-Type" content="text/html;charset=utf-8" />')
        parts.append('<link href="style.css" rel="stylesheet" type="text/css" />')
        
        if result.metadata and result.metadata.get('title'):
            parts.append(f'<title>{_escape_html(result.metadata["title"])}</title>')
        else:
            parts.append('<title>Ebook</title>')
        
        parts.append('</head><body>')
        
        # Main wrapper div
        parts.append('<div class="aria" id="aria_link-0">')
        
        # Content
        aria_class_counter = [1]  # Mutable counter for unique class names
        
        def get_aria_class():
            cls = f'aria{aria_class_counter[0]}'
            aria_class_counter[0] += 1
            return cls
        
        if self.merge_chapters:
            for chapter in result.chapters:
                # Wrap chapter content with classes
                wrapped = self._wrap_chapter_calibre(chapter, get_aria_class)
                parts.append(wrapped)
        else:
            for i, chapter in enumerate(result.chapters):
                wrapped = self._wrap_chapter_calibre(chapter, get_aria_class, id_suffix=f'aria_link-{i+26}')
                parts.append(wrapped)
        
        parts.append('</div>')
        parts.append('</body></html>')
        
        return '\n'.join(parts)
    
    def _wrap_chapter_calibre(self, html_content: str, get_class, id_suffix: str = '') -> str:
        """Wrap HTML content with class structure matching calibre's placement."""
        import re
        
        # Replace any existing calibre class names with aria
        html_content = self._replace_calibre_classes(html_content)
        
        # If content already has HTML structure (from extractors), return as-is
        # but wrapped in a class div
        if '<div' in html_content or '<p' in html_content or '<h1' in html_content or '<h2' in html_content:
            # Already has HTML structure, wrap with class
            cls = get_class()
            if id_suffix:
                return f'<div id="{id_suffix}" class="{cls}">{html_content}</div>'
            return f'<div class="{cls}">{html_content}</div>'
        
        # For plain text content, wrap in paragraphs with classes
        paragraphs = html_content.split('\n\n')
        wrapped_parts = []
        
        for para in paragraphs:
            para = para.strip()
            if not para:
                continue
            
            # Check if it's a heading (short line, maybe all caps)
            if len(para) < 100 and (para.isupper() or para.startswith('#')):
                # Treat as heading
                heading_text = para.lstrip('#').strip()
                cls_h = get_class()
                cls_span = get_class()
                wrapped_parts.append(
                    f'<h2 class="{cls_h}"><span class="{cls_span}">{heading_text}</span></h2>'
                )
            else:
                # Regular paragraph
                cls_p = get_class()
                # Check for first letter styling (drop cap indicator)
                if len(para) > 5 and para[0].isalpha():
                    # First paragraph of chapter - use first paragraph style
                    first_char_cls = get_class()
                    wrapped_parts.append(
                        f'<p class="{cls_p}"><span class="{first_char_cls}">{para}</span></p>'
                    )
                else:
                    wrapped_parts.append(f'<p class="{cls_p}">{para}</p>')
        
        return '\n'.join(wrapped_parts)
    
    def _replace_calibre_classes(self, html: str) -> str:
        """Replace calibre class names and IDs with aria equivalents."""
        import re
        
        # Replace class="calibre..." with class="aria..."
        html = re.sub(r'class="calibre(\d*)"', lambda m: f'class="aria{m.group(1)}"', html)
        
        # Replace id="calibre_link-..." with id="aria_link-..."
        html = re.sub(r'id="calibre_link-(\d+)"', lambda m: f'id="aria_link-{m.group(1)}"', html)
        
        # Replace href="#calibre_link-..." with href="#aria_link-..."
        html = re.sub(r'href="#calibre_link-(\d+)"', lambda m: f'href="#aria_link-{m.group(1)}"', html)
        
        # Keep class="whitespace" and class="softbreak" as-is (they're not calibre-specific)
        
        return html
    
    def add_alpha_channel_to_image(self, image_path: str) -> str:
        """
        Add alpha channel to an image file.
        
        Args:
            image_path: Path to the image file
            
        Returns:
            Path to the processed image with alpha channel
        """
        from PIL import Image
        
        try:
            img = Image.open(image_path)
            
            # Convert to RGBA if not already
            if img.mode != 'RGBA':
                img = img.convert('RGBA')
            
            # Save back to the same path
            img.save(image_path, 'PNG')
            
            return image_path
        except Exception as e:
            # If processing fails, return original
            return image_path
    
    def process_images_in_html(self, html_content: str, output_dir: str) -> str:
        """
        Find all image references in HTML and update them to point to extracted images.
        
        Args:
            html_content: HTML content with image references
            output_dir: Directory where output HTML is saved
            
        Returns:
            Updated HTML content with corrected image paths
        """
        import re
        import os
        
        if not self.alpha_images:
            return html_content
        
        # Create images directory if it doesn't exist
        images_dir = os.path.join(output_dir, 'images')
        os.makedirs(images_dir, exist_ok=True)
        
        # Pattern to find image tags
        img_pattern = re.compile(r'<img\s+[^>]*src=["\']([^"\']+)["\'][^>]*/?>', re.IGNORECASE)
        
        def replace_img(match):
            src = match.group(1)
            
            # Skip data URLs and external URLs
            if src.startswith('data:') or src.startswith('http://') or src.startswith('https://'):
                return match.group(0)
            
            # Check if we have a mapping for this path
            if hasattr(self, '_image_path_map') and src in self._image_path_map:
                new_src = self._image_path_map[src]
                return match.group(0).replace(src, new_src)
            
            # Try to find the image in the output directory
            img_path = os.path.join(output_dir, src)
            if not os.path.exists(img_path):
                # Try relative path from images directory
                img_path = os.path.join(images_dir, os.path.basename(src))
            
            if os.path.exists(img_path):
                # Image exists, keep the reference
                return match.group(0)
            
            return match.group(0)
        
        # Process all images in HTML
        return img_pattern.sub(replace_img, html_content)


def _escape_html(text: str) -> str:
    """Escape HTML special characters."""
    return (text
            .replace('&', '&amp;')
            .replace('<', '&lt;')
            .replace('>', '&gt;')
            .replace('"', '&quot;')
            .replace("'", '&#39;'))


def _default_css() -> str:
    """Return CSS for ebook output matching calibre structure."""
    return """
.aria {
    display: block;
    text-align: justify;
}

.aria1 {
    text-indent: 0;
    margin-top: 0;
    margin-bottom: 0;
    font-family: serif;
    line-height: 1.5;
}

.aria3 {
    text-indent: 0;
    margin-top: 0;
    margin-bottom: 0;
    text-align: center;
}

.aria5 {
    font-weight: bold;
    font-size: 1.5em;
    margin-top: 1.5em;
    margin-bottom: 0.5em;
}

.aria6 {
    font-weight: bold;
    font-size: 1.2em;
}

.aria9 {
    margin-top: 2em;
    margin-bottom: 2em;
}

.aria13 {
    font-weight: bold;
    font-size: 1.3em;
    margin-top: 1.5em;
    margin-bottom: 0.5em;
}

.aria14 {
    font-variant: small-caps;
}

.aria15 {
    font-style: italic;
}

.aria16 {
    text-indent: 1.5em;
    margin-top: 0;
    margin-bottom: 0;
}

.aria18 {
    text-decoration: none;
    color: inherit;
}

.aria19 {
    text-indent: 1.5em;
    margin-top: 0;
    margin-bottom: 0;
}

.aria20 {
    text-indent: 1.5em;
    margin-top: 0;
    margin-bottom: 0;
}

.aria21 {
    font-weight: bold;
    font-size: 1.3em;
    margin-top: 1.5em;
    margin-bottom: 0.5em;
}

.aria22 {
    max-width: 100%;
    height: auto;
    display: block;
    margin-left: auto;
    margin-right: auto;
}

.aria23 {
    max-width: 100%;
    height: auto;
    display: block;
    margin-left: auto;
    margin-right: auto;
}

.whitespace {
    margin-top: 0;
    margin-bottom: 0;
}

.softbreak {
    margin-top: 0;
    margin-bottom: 0;
}

h1, h2, h3, h4, h5, h6 {
    font-family: serif;
    margin-top: 1em;
    margin-bottom: 0.5em;
}

a {
    text-decoration: underline;
    color: inherit;
}

i {
    font-style: italic;
}

img {
    max-width: 100%;
    height: auto;
}
"""
