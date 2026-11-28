"""
Command-line interface for ebook-convert.
"""

import argparse
import sys
from pathlib import Path

from .converter import EbookConverter
from . import __version__


def main():
    parser = argparse.ArgumentParser(
        prog='ebook-convert',
        description='Convert ebooks to HTML using pure Python.'
    )
    
    parser.add_argument(
        'input',
        nargs='?',
        help='Input ebook file path'
    )
    
    parser.add_argument(
        'output',
        nargs='?',
        help='Output HTML file path (default: input filename with .html extension)'
    )
    
    parser.add_argument(
        '--list-formats',
        action='store_true',
        help='List supported input formats'
    )
    
    parser.add_argument(
        '--no-css',
        action='store_true',
        help='Do not include CSS styles in output'
    )
    
    parser.add_argument(
        '--no-merge',
        action='store_true',
        help='Do not merge chapters into single file'
    )
    
    parser.add_argument(
        '--no-alpha',
        action='store_true',
        help='Do not add alpha channel to images'
    )
    
    parser.add_argument(
        '--version',
        action='version',
        version=f'ebook-convert {__version__}'
    )
    
    args = parser.parse_args()
    
    # Handle --list-formats
    if args.list_formats:
        converter = EbookConverter()
        formats = converter.get_supported_formats()
        print("Supported formats:")
        for fmt in formats:
            print(f"  {fmt}")
        return 0
    
    # Check if input file was provided
    if not args.input:
        parser.print_help()
        return 1
    
    # Validate input file
    input_path = Path(args.input)
    if not input_path.exists():
        print(f"Error: Input file not found: {input_path}", file=sys.stderr)
        return 1
    
    # Determine output path
    if args.output:
        output_path = Path(args.output)
    else:
        output_path = input_path.with_suffix('.html')
    
    # Create converter
    converter = EbookConverter(
        include_css=not args.no_css,
        merge_chapters=not args.no_merge,
        alpha_images=not args.no_alpha
    )
    
    # Check format support
    if not converter.can_convert(str(input_path)):
        print(f"Error: Unsupported format: {input_path.suffix}", file=sys.stderr)
        print("Use --list-formats to see supported formats.", file=sys.stderr)
        return 1
    
    # Convert
    try:
        print(f"Converting {input_path} to {output_path}...")
        result = converter.convert_file(str(input_path), str(output_path))
        print(f"Done! Converted {result.chapter_count} chapters ({result.total_chars} chars)")
        if result.metadata:
            if 'title' in result.metadata:
                print(f"  Title: {result.metadata['title']}")
            if 'author' in result.metadata:
                print(f"  Author: {result.metadata['author']}")
        return 0
    except Exception as e:
        print(f"Error during conversion: {e}", file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
