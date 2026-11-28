"""
FictionBook (FB2) extractor - extracts content from .fb2 files.

FB2 is an XML-based format for fiction books.
"""

import html
from xml.etree import ElementTree as ET

from .base import BaseExtractor, ConversionResult


# FB2 namespaces
FB2_NS = 'http://www.gribuser.ru/xml/fictionbook/2.0'


class FB2Extractor(BaseExtractor):
    """Extract content from FictionBook files."""
    
    FORMAT_NAME = "FB2"
    SUPPORTED_EXTENSIONS = ['.fb2']
    
    def extract(self, file_path: str) -> ConversionResult:
        result = ConversionResult(input_path=file_path)
        
        # Read and parse FB2
        with open(file_path, 'rb') as f:
            data = f.read()
        
        # Try different encodings
        text = None
        for encoding in ['utf-8', 'windows-1251', 'koi8-r', 'iso-8859-1']:
            try:
                text = data.decode(encoding)
                break
            except UnicodeDecodeError:
                continue
        
        if text is None:
            text = data.decode('utf-8', errors='replace')
        
        tree = ET.fromstring(text)
        
        # Extract metadata
        result.metadata = self._extract_metadata(tree)
        
        # Extract content
        chapters = self._extract_chapters(tree)
        
        result.chapters = chapters
        result.chapter_count = len(chapters)
        result.total_chars = sum(len(c) for c in chapters)
        
        result.css = """
body {
    font-family: Georgia, 'Times New Roman', serif;
    line-height: 1.6;
    color: #333;
    max-width: 800px;
    margin: 0 auto;
    padding: 20px;
}

.chapter {
    margin-bottom: 2em;
}

h1, h2, h3 {
    color: #1a1a1a;
}

p {
    text-indent: 1.5em;
    margin-bottom: 0.5em;
}

p:first-of-type {
    text-indent: 0;
}

epigraph {
    margin: 1em 2em;
    font-style: italic;
    color: #666;
}

cite {
    margin: 1em 2em;
    padding-left: 1em;
    border-left: 3px solid #ccc;
}

author {
    font-weight: bold;
}

title {
    font-size: 1.2em;
    font-weight: bold;
}
"""
        
        return result
    
    def _extract_metadata(self, tree: ET.Element) -> dict[str, str]:
        """Extract metadata from FB2."""
        metadata = {}
        
        # Find title-info section
        for elem in tree.iter():
            if elem.tag.endswith('title-info') or elem.tag == f'{{{FB2_NS}}}title-info':
                # Get book title
                for child in elem:
                    if child.tag.endswith('book-title') or child.tag == f'{{{FB2_NS}}}book-title':
                        if child.text:
                            metadata['title'] = child.text.strip()
                
                # Get author
                for child in elem:
                    if child.tag.endswith('author') or child.tag == f'{{{FB2_NS}}}author':
                        first_name = ''
                        middle_name = ''
                        last_name = ''
                        for author_child in child:
                            if author_child.tag.endswith('first-name'):
                                first_name = author_child.text or ''
                            elif author_child.tag.endswith('middle-name'):
                                middle_name = author_child.text or ''
                            elif author_child.tag.endswith('last-name'):
                                last_name = author_child.text or ''
                        
                        parts = [p for p in [first_name, middle_name, last_name] if p]
                        if parts:
                            metadata['author'] = ' '.join(parts)
                        break
                
                # Get language
                for child in elem:
                    if child.tag.endswith('lang') or child.tag == f'{{{FB2_NS}}}lang':
                        if child.text:
                            metadata['language'] = child.text.strip()
                
                break
        
        return metadata
    
    def _extract_chapters(self, tree: ET.Element) -> list[str]:
        """Extract chapters from FB2."""
        chapters = []
        
        # Find body elements (FB2 can have multiple bodies)
        for elem in tree.iter():
            if elem.tag.endswith('body') or elem.tag == f'{{{FB2_NS}}}body':
                body_chapters = self._extract_body(elem)
                chapters.extend(body_chapters)
        
        return chapters if chapters else ['<p>No content found.</p>']
    
    def _extract_body(self, body: ET.Element) -> list[str]:
        """Extract content from a body element."""
        chapters = []
        current_chapter = []
        
        for elem in body:
            tag = elem.tag.split('}')[-1] if '}' in elem.tag else elem.tag
            
            if tag == 'section':
                # New section = new chapter
                if current_chapter:
                    chapters.append('\n'.join(current_chapter))
                    current_chapter = []
                
                section_content = self._extract_section(elem)
                if section_content.strip():
                    chapters.append(section_content)
            else:
                # Content outside sections
                content = self._element_to_html(elem)
                if content.strip():
                    current_chapter.append(content)
        
        # Don't forget the last chapter
        if current_chapter:
            chapters.append('\n'.join(current_chapter))
        
        return chapters
    
    def _extract_section(self, section: ET.Element) -> str:
        """Extract content from a section element."""
        parts = []
        
        for elem in section:
            tag = elem.tag.split('}')[-1] if '}' in elem.tag else elem.tag
            
            if tag == 'title':
                title_html = self._element_to_html(elem)
                parts.append(f'<h2>{title_html}</h2>')
            elif tag == 'epigraph':
                epigraph_html = self._element_to_html(elem)
                parts.append(f'<blockquote class="epigraph">{epigraph_html}</blockquote>')
            elif tag == 'p':
                p_html = self._element_to_html(elem)
                parts.append(f'<p>{p_html}</p>')
            elif tag == 'poem':
                poem_html = self._element_to_html(elem)
                parts.append(f'<div class="poem">{poem_html}</div>')
            elif tag == 'cite':
                cite_html = self._element_to_html(elem)
                parts.append(f'<blockquote class="cite">{cite_html}</blockquote>')
            elif tag == 'subtitle':
                subtitle_html = self._element_to_html(elem)
                parts.append(f'<h3>{subtitle_html}</h3>')
            elif tag == 'image':
                # Handle images (reference by id)
                href = elem.get('href', '')
                if href.startswith('#'):
                    href = href[1:]
                parts.append(f'<img src="{href}" alt="Image"/>')
            elif tag == 'empty-line':
                parts.append('<br/>')
        
        return '\n'.join(parts)
    
    def _element_to_html(self, elem: ET.Element) -> str:
        """Convert an XML element to HTML."""
        tag = elem.tag.split('}')[-1] if '}' in elem.tag else elem.tag
        
        # Handle text content
        if elem.text:
            text = html.escape(elem.text.strip())
        else:
            text = ''
        
        # Handle children
        child_parts = []
        for child in elem:
            child_html = self._element_to_html(child)
            if child_html:
                child_parts.append(child_html)
            if child.tail:
                child_parts.append(html.escape(child.tail.strip()))
        
        content = ' '.join([text] + child_parts).strip()
        
        # Wrap in appropriate HTML tag
        if tag == 'strong' or tag == 'b':
            return f'<strong>{content}</strong>'
        elif tag == 'emphasis' or tag == 'i':
            return f'<em>{content}</em>'
        elif tag == 'a':
            href = html.escape(elem.get('href', ''))
            return f'<a href="{href}">{content}</a>'
        elif tag == 'style':
            return f'<span class="style">{content}</span>'
        
        return content
