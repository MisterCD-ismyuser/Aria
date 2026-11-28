"""
DOCX extractor - extracts HTML from Word documents using mammoth.
"""

from typing import Optional
from .base import BaseExtractor, ConversionResult


class DOCXExtractor(BaseExtractor):
    """Extract content from DOCX files."""
    
    FORMAT_NAME = "DOCX"
    SUPPORTED_EXTENSIONS = ['.docx', '.doc']
    
    def extract(self, file_path: str) -> ConversionResult:
        import mammoth
        
        result = ConversionResult(input_path=file_path)
        
        with open(file_path, 'rb') as f:
            # Convert DOCX to HTML using mammoth
            mammoth_result = mammoth.convert_to_html(f)
            html = mammoth_result.value
            
            # Get messages (warnings)
            if mammoth_result.messages:
                # Log warnings but don't fail
                pass
        
        # Extract metadata from the DOCX
        result.metadata = self._extract_metadata(file_path)
        
        # Split HTML into chapters based on headings
        chapters = self._split_into_chapters(html)
        
        result.chapters = chapters
        result.chapter_count = len(chapters)
        result.total_chars = sum(len(c) for c in chapters)
        
        # DOCX-specific CSS
        result.css = """
body {
    font-family: Calibri, Arial, sans-serif;
    line-height: 1.5;
    color: #333;
}

h1, h2, h3, h4, h5, h6 {
    color: #1a1a1a;
    margin-top: 1.5em;
    margin-bottom: 0.5em;
}

p {
    margin-bottom: 0.8em;
}

table {
    border-collapse: collapse;
    width: 100%;
    margin: 1em 0;
}

th, td {
    border: 1px solid #ddd;
    padding: 8px;
    text-align: left;
}

th {
    background-color: #f2f2f2;
}

img {
    max-width: 100%;
    height: auto;
}

ul, ol {
    margin-left: 2em;
    margin-bottom: 1em;
}

blockquote {
    margin: 1em 2em;
    padding-left: 1em;
    border-left: 3px solid #ccc;
    color: #666;
}
"""
        
        return result
    
    def _extract_metadata(self, file_path: str) -> dict[str, str]:
        """Extract metadata from DOCX file."""
        metadata = {}
        
        try:
            from docx import Document
            doc = Document(file_path)
            
            props = doc.core_properties
            if props.title:
                metadata['title'] = props.title
            if props.author:
                metadata['author'] = props.author
            if props.subject:
                metadata['description'] = props.subject
            if props.keywords:
                metadata['keywords'] = props.keywords
            if props.comments:
                metadata['comments'] = props.comments
                
        except Exception:
            pass
        
        return metadata
    
    def _split_into_chapters(self, html: str) -> list[str]:
        """Split HTML into chapters based on heading tags."""
        import re
        
        # Split on h1 or h2 tags
        # This regex looks for h1 or h2 opening tags
        split_pattern = r'(?=<(?:h1|h2)[\s>])'
        parts = re.split(split_pattern, html, flags=re.IGNORECASE)
        
        # Filter empty parts
        chapters = [p.strip() for p in parts if p.strip()]
        
        # If no headings found, return as single chapter
        if len(chapters) <= 1:
            return [html] if html.strip() else ['<p>No content found.</p>']
        
        return chapters
