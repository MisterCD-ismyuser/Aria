"""
EPUB extractor - extracts HTML from EPUB files.

EPUB is just a ZIP file containing:
- XHTML/HTML files (the content)
- CSS files (styling)
- Images
- Metadata (OPF file)
- Navigation (NCX file)
"""

import os
import posixpath
import re
import html
from pathlib import Path
from typing import Optional
from xml.etree import ElementTree as ET

from .base import BaseExtractor, ConversionResult


# XHTML namespace
XHTML_NS = 'http://www.w3.org/1999/xhtml'
OPF_NS = 'http://www.idpf.org/2007/opf'
NCX_NS = 'http://www.daisy.org/z3986/2005/ncx/'


class EPUBExtractor(BaseExtractor):
    """Extract HTML content from EPUB files."""
    
    FORMAT_NAME = "EPUB"
    SUPPORTED_EXTENSIONS = ['.epub']
    
    def extract(self, file_path: str) -> ConversionResult:
        import zipfile
        
        result = ConversionResult(input_path=file_path)
        
        # Create images directory
        import tempfile
        temp_images_dir = tempfile.mkdtemp(prefix='ebook_convert_images_')
        
        with zipfile.ZipFile(file_path, 'r') as zf:
            # Find the OPF file (package document)
            opf_path = self._find_opf(zf)
            if opf_path is None:
                raise ValueError(f"Invalid EPUB: cannot find OPF file in {file_path}")
            
            opf_dir = posixpath.dirname(opf_path)
            
            # Parse OPF for metadata and manifest
            opf_data = zf.read(opf_path)
            opf_tree = ET.fromstring(opf_data)
            
            # Extract metadata
            result.metadata = self._extract_metadata(opf_tree)
            
            # Get manifest items
            manifest = self._get_manifest(opf_tree)
            
            # Get spine order
            spine_ids = self._get_spine(opf_tree)
            
            # Extract CSS
            result.css = self._extract_css(zf, opf_dir, manifest)
            
            # Extract images to temp directory
            all_images = []
            for item_id, item_info in manifest.items():
                media_type = item_info.get('media-type', '')
                href = item_info.get('href', '')
                
                # Check if this is an image
                if 'image' in media_type or href.endswith(('.png', '.jpg', '.jpeg', '.gif', '.svg')):
                    full_path = posixpath.join(opf_dir, href) if opf_dir else href
                    try:
                        img_data = zf.read(full_path)
                        img_filename = os.path.basename(href)
                        img_path = os.path.join(temp_images_dir, img_filename)
                        
                        # Preserve original format (PNG with alpha, JPEG, etc.)
                        with open(img_path, 'wb') as f:
                            f.write(img_data)
                        
                        all_images.append({
                            'filename': img_filename,
                            'path': img_path,
                            'original_path': href,
                        })
                    except KeyError:
                        pass
            
            result.images_extracted = all_images
            result.temp_images_dir = temp_images_dir
            
            # Build image path map for rewriting src attributes in HTML
            self._opf_dir = opf_dir
            self._epub_image_map: dict[str, str] = {}
            for img_info in all_images:
                self._epub_image_map[img_info['original_path']] = img_info['filename']
            
            # Extract content in spine order
            chapters = []
            for item_id in spine_ids:
                item = manifest.get(item_id)
                if item is None:
                    continue
                
                media_type = item.get('media-type', '')
                href = item.get('href', '')
                
                # Only process HTML content
                if 'html' in media_type or href.endswith(('.html', '.xhtml', '.htm')):
                    full_path = posixpath.join(opf_dir, href) if opf_dir else href
                    try:
                        html_content = zf.read(full_path)
                        chapter_html = self._process_html(html_content, full_path)
                        if chapter_html.strip():
                            chapters.append(chapter_html)
                    except KeyError:
                        # File not found in ZIP, skip
                        pass
            
            result.chapters = chapters
            result.chapter_count = len(chapters)
            result.total_chars = sum(len(c) for c in chapters)
            
            # If no chapters found from spine, try to find any HTML files
            if not chapters:
                chapters = self._fallback_extract(zf)
                result.chapters = chapters
                result.chapter_count = len(chapters)
                result.total_chars = sum(len(c) for c in chapters)
        
        return result
    
    def _find_opf(self, zf: 'zipfile.ZipFile') -> Optional[str]:
        """Find the OPF file path from container.xml."""
        try:
            container_data = zf.read('META-INF/container.xml')
            container_tree = ET.fromstring(container_data)
            
            # Find rootfile element
            for rootfile in container_tree.iter():
                if rootfile.tag.endswith('rootfile'):
                    media_type = rootfile.get('media-type', '')
                    full_path = rootfile.get('full-path', '')
                    if 'oebps-package' in media_type.lower() or full_path.endswith('.opf'):
                        return full_path
        except (KeyError, ET.ParseError):
            pass
        
        # Fallback: look for any .opf file
        for name in zf.namelist():
            if name.endswith('.opf') and not name.startswith('.'):
                return name
        
        return None
    
    def _extract_metadata(self, opf_tree: ET.Element) -> dict[str, str]:
        """Extract metadata from OPF tree."""
        metadata = {}
        
        # Find metadata element
        for elem in opf_tree.iter():
            if elem.tag.endswith('metadata') or elem.tag == f'{{{OPF_NS}}}metadata':
                for child in elem:
                    tag = child.tag.split('}')[-1] if '}' in child.tag else child.tag
                    text = child.text or ''
                    if text.strip():
                        if tag == 'title':
                            metadata['title'] = text.strip()
                        elif tag == 'creator':
                            metadata['author'] = text.strip()
                        elif tag == 'language':
                            metadata['language'] = text.strip()
                        elif tag == 'identifier':
                            metadata['identifier'] = text.strip()
                        elif tag == 'publisher':
                            metadata['publisher'] = text.strip()
                        elif tag == 'description':
                            metadata['description'] = text.strip()
                break
        
        return metadata
    
    def _get_manifest(self, opf_tree: ET.Element) -> dict[str, dict]:
        """Get manifest items from OPF."""
        manifest = {}
        
        for elem in opf_tree.iter():
            if elem.tag.endswith('manifest') or elem.tag == f'{{{OPF_NS}}}manifest':
                for item in elem:
                    item_id = item.get('id', '')
                    if item_id:
                        manifest[item_id] = {
                            'href': item.get('href', ''),
                            'media-type': item.get('media-type', ''),
                        }
                break
        
        return manifest
    
    def _get_spine(self, opf_tree: ET.Element) -> list[str]:
        """Get spine item references in order."""
        spine_ids = []
        
        for elem in opf_tree.iter():
            if elem.tag.endswith('spine') or elem.tag == f'{{{OPF_NS}}}spine':
                for itemref in elem:
                    idref = itemref.get('idref', '')
                    if idref:
                        spine_ids.append(idref)
                break
        
        return spine_ids
    
    def _extract_css(self, zf: 'zipfile.ZipFile', opf_dir: str, 
                     manifest: dict[str, dict]) -> Optional[str]:
        """Extract CSS from the EPUB."""
        css_parts = []
        
        for item_id, item_info in manifest.items():
            media_type = item_info.get('media-type', '')
            href = item_info.get('href', '')
            
            if 'css' in media_type or href.endswith('.css'):
                full_path = posixpath.join(opf_dir, href) if opf_dir else href
                try:
                    css_data = zf.read(full_path).decode('utf-8', errors='replace')
                    css_parts.append(css_data)
                except (KeyError, UnicodeDecodeError):
                    pass
        
        return '\n'.join(css_parts) if css_parts else None
    
    def _process_html(self, html_data: bytes, file_path: str) -> str:
        """Process HTML content, fixing paths and extracting body."""
        try:
            # Try parsing as XHTML first
            tree = ET.fromstring(html_data)
            
            # Try to find body
            body = None
            for elem in tree.iter():
                if elem.tag.endswith('body') or elem.tag == f'{{{XHTML_NS}}}body':
                    body = elem
                    break
            
            if body is not None:
                # Remove namespace prefixes for cleaner output
                html = self._strip_namespaces(body)
                html = self._rewrite_image_paths(html, file_path)
                return html
            else:
                # No body found, return the whole thing
                return self._rewrite_image_paths(self._strip_namespaces(tree), file_path)
        
        except ET.ParseError:
            # If XML parsing fails, try as HTML
            return self._rewrite_image_paths(self._fallback_html_process(html_data), file_path)
    
    def _rewrite_image_paths(self, html: str, xhtml_path: str) -> str:
        """Rewrite EPUB-internal image src paths to flat images/ paths.
        
        EPUB stores images at paths like 'Images/cover.jpg' inside the ZIP,
        but in the XHTML they're referenced relative to the XHTML file's location
        (e.g. '../Images/cover.jpg').  After extraction all images are flattened
        into a single 'images/' directory, so the src attributes need rewriting.
        """
        if not hasattr(self, '_epub_image_map') or not self._epub_image_map:
            return html
        
        xhtml_dir = posixpath.dirname(xhtml_path)
        img_pattern = re.compile(r'(<img[^>]*src=")([^"]+)("[^>]*>)', re.IGNORECASE)
        
        def _replace(m):
            prefix, src, suffix = m.group(1), m.group(2), m.group(3)
            
            # Skip external URLs and data URIs
            if src.startswith(('http://', 'https://', 'data:', '#')):
                return m.group(0)
            
            # Resolve XHTML-relative path to OPF-relative path
            resolved = posixpath.normpath(posixpath.join(xhtml_dir, src))
            if self._opf_dir and resolved.startswith(self._opf_dir + '/'):
                manifest_path = resolved[len(self._opf_dir) + 1:]
            else:
                manifest_path = resolved
            
            # Look up in image map by manifest-relative path
            filename = self._epub_image_map.get(manifest_path)
            if filename:
                return f'{prefix}images/{filename}{suffix}'
            
            # Fallback: try basename (handles odd EPUBs with inconsistent paths)
            basename = posixpath.basename(src)
            if basename in self._epub_image_map.values():
                return f'{prefix}images/{basename}{suffix}'
            
            return m.group(0)
        
        return img_pattern.sub(_replace, html)
    
    def _strip_namespaces(self, elem: ET.Element) -> str:
        """Remove namespace prefixes from element for cleaner HTML output."""
        # Get inner HTML without the root tag
        parts = []
        
        if elem.text:
            parts.append(html.escape(elem.text.strip()))
        
        for child in elem:
            child_html = self._element_to_html_clean(child)
            if child_html:
                parts.append(child_html)
            if child.tail:
                parts.append(html.escape(child.tail.strip()))
        
        return '\n'.join(parts)
    
    def _element_to_html_clean(self, elem: ET.Element) -> str:
        """Convert element to clean HTML without namespaces."""
        # Get the local tag name (without namespace)
        tag = elem.tag.split('}')[-1] if '}' in elem.tag else elem.tag
        
        # Build content
        content_parts = []
        if elem.text:
            content_parts.append(html.escape(elem.text))
        
        for child in elem:
            child_html = self._element_to_html_clean(child)
            if child_html:
                content_parts.append(child_html)
            if child.tail:
                content_parts.append(html.escape(child.tail))
        
        content = ''.join(content_parts)
        
        # Self-closing tags
        if tag in ('img', 'br', 'hr', 'meta', 'link'):
            attrs = self._get_attrs(elem)
            return f'<{tag}{attrs}/>'
        
        # Regular tags
        attrs = self._get_attrs(elem)
        return f'<{tag}{attrs}>{content}</{tag}>'
    
    def _get_attrs(self, elem: ET.Element) -> str:
        """Get element attributes as string."""
        attrs = []
        for key, value in elem.attrib.items():
            # Strip namespace from attribute names
            local_key = key.split('}')[-1] if '}' in key else key
            attrs.append(f'{local_key}="{html.escape(value)}"')
        return ' ' + ' '.join(attrs) if attrs else ''
    
    def _fallback_html_process(self, html_data: bytes) -> str:
        """Fallback HTML processing for malformed content."""
        text = html_data.decode('utf-8', errors='replace')
        
        # Simple body extraction using string matching
        body_start = text.lower().find('<body')
        if body_start == -1:
            body_start = text.lower().find('<div')
        
        body_end = text.lower().rfind('</body>')
        if body_end == -1:
            body_end = text.lower().rfind('</div>')
        
        if body_start != -1 and body_end != -1:
            # Find the end of the opening tag
            tag_end = text.find('>', body_start)
            if tag_end != -1:
                return text[tag_end+1:body_end]
        
        return text
    
    def _fallback_extract(self, zf: 'zipfile.ZipFile') -> list[str]:
        """Fallback extraction when spine-based extraction fails."""
        chapters = []
        
        # Find all HTML files
        html_files = sorted([
            f for f in zf.namelist()
            if f.endswith(('.html', '.xhtml', '.htm'))
            and not f.startswith('.')
            and 'META-INF' not in f
        ])
        
        for html_file in html_files:
            try:
                html_data = zf.read(html_file)
                chapter_html = self._process_html(html_data, html_file)
                if chapter_html.strip():
                    chapters.append(chapter_html)
            except Exception:
                pass
        
        return chapters
