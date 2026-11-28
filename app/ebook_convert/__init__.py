"""
ebook_convert - Convert ebooks to HTML using pure Python.

Supported formats:
- EPUB (.epub) - via zipfile + lxml
- PDF (.pdf) - via pdfminer.six
- DOCX (.docx) - via mammoth
- MOBI (.mobi) - via mobi (optional)
- TXT (.txt, .text) - plain text
- RTF (.rtf) - via pyth (optional)
- FB2 (.fb2) - FictionBook via lxml
- HTML (.html, .xhtml, .htm) - passthrough
- CBZ/CBR (.cbz, .cbr) - comic archives (images to HTML)
"""

__version__ = "0.1.0"
__license__ = "AGPL-3.0-only"

from .converter import EbookConverter

__all__ = ["EbookConverter", "convert", "convert_file"]

# Convenience function
def convert(input_path: str, output_path: str, **kwargs) -> None:
    """Convert an ebook file to HTML."""
    converter = EbookConverter(**kwargs)
    converter.convert_file(input_path, output_path)

def convert_file(input_path: str, output_path: str, **kwargs) -> None:
    """Alias for convert()."""
    convert(input_path, output_path, **kwargs)
