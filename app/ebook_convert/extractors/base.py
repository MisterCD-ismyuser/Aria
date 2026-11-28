"""
Base class for all format extractors.
"""

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Optional


@dataclass
class ConversionResult:
    """Result of extracting content from an ebook."""
    
    # Book content as list of chapter HTML strings
    chapters: list[str] = field(default_factory=list)
    
    # Book metadata
    metadata: dict[str, str] = field(default_factory=dict)
    
    # Optional CSS from the source
    css: Optional[str] = None
    
    # Input file path
    input_path: Optional[str] = None
    
    # Output file path (set after writing)
    output_path: Optional[str] = None
    
    # Stats
    chapter_count: int = 0
    total_chars: int = 0
    
    # For PDF/extractors that extract images
    temp_images_dir: Optional[str] = None
    images_extracted: list = field(default_factory=list)


class BaseExtractor(ABC):
    """Base class for format-specific extractors."""
    
    # Override in subclasses
    FORMAT_NAME: str = "unknown"
    SUPPORTED_EXTENSIONS: list[str] = []
    
    @abstractmethod
    def extract(self, file_path: str) -> ConversionResult:
        """
        Extract content from an ebook file.
        
        Args:
            file_path: Path to the ebook file
            
        Returns:
            ConversionResult with chapters, metadata, and CSS
        """
        pass
    
    def _read_file(self, file_path: str) -> bytes:
        """Read file contents as bytes."""
        with open(file_path, 'rb') as f:
            return f.read()
    
    def _combine_chapters(self, html_parts: list[str], 
                          wrapper_tag: str = 'div') -> list[str]:
        """Combine multiple HTML fragments into chapters."""
        if not html_parts:
            return ['<p>No content found.</p>']
        return html_parts
