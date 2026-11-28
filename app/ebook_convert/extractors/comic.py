"""
Comic archive extractor (CBZ, CBR, CB7, CBC).

Comics are just ZIP/RAR archives containing images.
We convert them to an HTML gallery of images.
"""

import os
import base64
from pathlib import Path
from typing import Optional

from .base import BaseExtractor, ConversionResult


class ComicExtractor(BaseExtractor):
    """Extract content from comic archive files (CBZ, CBR, etc.)."""
    
    FORMAT_NAME = "Comic"
    SUPPORTED_EXTENSIONS = ['.cbz', '.cbr', '.cb7', '.cbc']
    
    def extract(self, file_path: str) -> ConversionResult:
        result = ConversionResult(input_path=file_path)
        
        ext = Path(file_path).suffix.lower()
        
        if ext == '.cbz' or ext == '.zip':
            images = self._extract_from_zip(file_path)
        elif ext == '.cbr':
            images = self._extract_from_rar(file_path)
        elif ext == '.cb7':
            images = self._extract_from_7z(file_path)
        else:
            images = []
        
        # Sort images naturally
        images = self._natural_sort(images)
        
        # Convert images to HTML
        chapters = []
        for i, (name, data, media_type) in enumerate(images):
            # Convert image to base64 data URL
            b64_data = base64.b64encode(data).decode('ascii')
            data_url = f'data:{media_type};base64,{b64_data}'
            
            chapter_html = f'''<div class="comic-page">
    <img src="{data_url}" alt="Page {i+1}" />
</div>'''
            chapters.append(chapter_html)
        
        if not chapters:
            chapters = ['<p>No images found in comic archive.</p>']
        
        result.chapters = chapters
        result.chapter_count = len(chapters)
        result.total_chars = 0  # Not applicable for images
        
        # Get title from filename
        result.metadata['title'] = Path(file_path).stem
        
        # Comic-specific CSS
        result.css = """
body {
    background-color: #1a1a1a;
    margin: 0;
    padding: 0;
}

.comic-page {
    text-align: center;
    margin: 0 auto;
    padding: 10px;
    background-color: white;
    max-width: 100%;
}

.comic-page img {
    max-width: 100%;
    height: auto;
    box-shadow: 0 2px 8px rgba(0,0,0,0.3);
}
"""
        
        return result
    
    def _extract_from_zip(self, file_path: str) -> list[tuple[str, bytes, str]]:
        """Extract images from ZIP (CBZ)."""
        import zipfile
        
        images = []
        
        with zipfile.ZipFile(file_path, 'r') as zf:
            for name in zf.namelist():
                if self._is_image(name):
                    data = zf.read(name)
                    media_type = self._get_media_type(name)
                    images.append((name, data, media_type))
        
        return images
    
    def _extract_from_rar(self, file_path: str) -> list[tuple[str, bytes, str]]:
        """Extract images from RAR (CBR)."""
        try:
            import rarfile
            images = []
            
            with rarfile.RarFile(file_path) as rf:
                for name in rf.namelist():
                    if self._is_image(name):
                        data = rf.read(name)
                        media_type = self._get_media_type(name)
                        images.append((name, data, media_type))
            
            return images
        except ImportError:
            # rarfile not installed
            return []
    
    def _extract_from_7z(self, file_path: str) -> list[tuple[str, bytes, str]]:
        """Extract images from 7z (CB7)."""
        try:
            import py7zr
            images = []
            
            with py7zr.SevenZipFile(file_path, mode='r') as archive:
                for name, data in archive.readall():
                    if self._is_image(name):
                        media_type = self._get_media_type(name)
                        images.append((name, data, media_type))
            
            return images
        except ImportError:
            # py7zr not installed
            return []
    
    def _is_image(self, filename: str) -> bool:
        """Check if a filename is an image."""
        ext = Path(filename).suffix.lower()
        return ext in {'.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp'}
    
    def _get_media_type(self, filename: str) -> str:
        """Get MIME type for an image file."""
        ext = Path(filename).suffix.lower()
        media_types = {
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.png': 'image/png',
            '.gif': 'image/gif',
            '.bmp': 'image/bmp',
            '.webp': 'image/webp',
        }
        return media_types.get(ext, 'image/png')
    
    def _natural_sort(self, items: list) -> list:
        """Sort items naturally (numerically aware)."""
        import re
        
        def natural_key(s):
            return [int(c) if c.isdigit() else c.lower() 
                    for c in re.split(r'(\d+)', str(s[0]))]
        
        return sorted(items, key=natural_key)
