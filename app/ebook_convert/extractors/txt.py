"""
Plain text extractor.
"""

import html
from .base import BaseExtractor, ConversionResult


class TXTExtractor(BaseExtractor):
    """Extract content from plain text files."""
    
    FORMAT_NAME = "TXT"
    SUPPORTED_EXTENSIONS = ['.txt', '.text']
    
    def extract(self, file_path: str) -> ConversionResult:
        result = ConversionResult(input_path=file_path)
        
        # Read with encoding detection
        text = self._read_with_encoding(file_path)
        
        # Split into chapters (double newline separated)
        chapters = self._split_chapters(text)
        
        # Convert to HTML
        html_chapters = [self._text_to_html(ch) for ch in chapters]
        
        result.chapters = html_chapters
        result.chapter_count = len(html_chapters)
        result.total_chars = sum(len(c) for c in html_chapters)
        
        result.css = """
body {
    font-family: Georgia, 'Times New Roman', serif;
    line-height: 1.8;
    color: #333;
    max-width: 800px;
    margin: 0 auto;
    padding: 20px;
}

.chapter {
    margin-bottom: 2em;
}

p {
    text-indent: 1.5em;
    margin-bottom: 0.5em;
}

p:first-of-type {
    text-indent: 0;
}
"""
        
        return result
    
    def _read_with_encoding(self, file_path: str) -> str:
        """Read file with automatic encoding detection."""
        encodings = ['utf-8', 'latin-1', 'cp1252', 'ascii']
        
        for encoding in encodings:
            try:
                with open(file_path, 'r', encoding=encoding) as f:
                    return f.read()
            except (UnicodeDecodeError, UnicodeError):
                continue
        
        # Final fallback
        with open(file_path, 'r', encoding='utf-8', errors='replace') as f:
            return f.read()
    
    def _split_chapters(self, text: str) -> list[str]:
        """Split text into chapters based on empty lines."""
        import re
        
        # Split on multiple empty lines
        chapters = re.split(r'\n\s*\n\s*\n', text)
        
        # Filter empty chapters
        chapters = [ch.strip() for ch in chapters if ch.strip()]
        
        # If no clear chapters, split by paragraphs
        if len(chapters) <= 1:
            paragraphs = text.split('\n')
            # Group paragraphs into reasonable chunks
            chunk_size = 20
            chapters = []
            for i in range(0, len(paragraphs), chunk_size):
                chunk = '\n'.join(paragraphs[i:i+chunk_size])
                if chunk.strip():
                    chapters.append(chunk)
        
        return chapters if chapters else ['']
    
    def _text_to_html(self, text: str) -> str:
        """Convert plain text to HTML paragraphs."""
        paragraphs = []
        
        for line in text.split('\n'):
            line = line.strip()
            if line:
                paragraphs.append(f'<p>{html.escape(line)}</p>')
        
        return '\n'.join(paragraphs) if paragraphs else '<p></p>'
