"""
HTML extractor - extracts body content from HTML/XHTML files.
"""

import re
from .base import BaseExtractor, ConversionResult


class HTMLExtractor(BaseExtractor):
    """Extract content from HTML/XHTML files (extract body content only)."""
    
    FORMAT_NAME = "HTML"
    SUPPORTED_EXTENSIONS = ['.html', '.htm', '.xhtml']
    
    def extract(self, file_path: str) -> ConversionResult:
        result = ConversionResult(input_path=file_path)
        
        # Read HTML file
        html_content = self._read_file(file_path)
        
        # Try different encodings
        text = None
        for encoding in ['utf-8', 'latin-1', 'cp1252']:
            try:
                text = html_content.decode(encoding)
                break
            except UnicodeDecodeError:
                continue
        
        if text is None:
            text = html_content.decode('utf-8', errors='replace')
        
        # Extract metadata if possible
        result.metadata = self._extract_metadata_from_html(text)
        
        # Extract body content only
        body_content = self._extract_body(text)
        
        # For HTML, we return the content as a single chapter
        result.chapters = [body_content] if body_content.strip() else [text]
        result.chapter_count = 1
        result.total_chars = len(body_content)
        
        return result
    
    def _extract_body(self, html: str) -> str:
        """Extract body content from HTML, removing html/head tags."""
        # Try to find body content
        body_match = re.search(r'<body[^>]*>(.*?)</body>', html, re.IGNORECASE | re.DOTALL)
        if body_match:
            content = body_match.group(1).strip()
            # Remove outer wrapper div if it exists (calibre/aria-style)
            content = re.sub(r'^<div\s+class="(calibre|aria)"[^>]*>', '', content)
            content = re.sub(r'</div>$', '', content)
            return content
        
        # If no body found, try to extract content after </head>
        head_match = re.search(r'</head>(.*)', html, re.IGNORECASE | re.DOTALL)
        if head_match:
            content = head_match.group(1).strip()
            # Remove outer wrapper div if it exists
            content = re.sub(r'^<div\s+class="(calibre|aria)"[^>]*>', '', content)
            content = re.sub(r'</div>$', '', content)
            return content
        
        # Return original if no structure found
        return html
    
    def _extract_metadata_from_html(self, html: str) -> dict[str, str]:
        """Extract basic metadata from HTML."""
        metadata = {}
        
        # Extract title
        title_match = re.search(r'<title>(.*?)</title>', html, re.IGNORECASE | re.DOTALL)
        if title_match:
            metadata['title'] = title_match.group(1).strip()
        
        # Extract author from meta tags
        author_match = re.search(
            r'<meta\s+[^>]*name=["\']author["\'][^>]*content=["\'](.*?)["\']',
            html, re.IGNORECASE
        )
        if author_match:
            metadata['author'] = author_match.group(1).strip()
        
        return metadata
