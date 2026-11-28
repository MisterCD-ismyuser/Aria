// ── Book Tools Panel - controls for reading (font, color, playback) ──

import * as bridge from '../../bridge.js';
import * as config from '../../config.js';
import { loadBook } from '../player/audiobook-queue-actions.ts';
import { getAudiobookState, subscribeAudiobook } from '../player/audiobook-queue.ts';
import { escHtml } from './shared.js';
import { closeOnOutsideClick } from './modal-helpers.js';
import type { EpubRenderer } from './epub-renderer.js';

export interface BookToolsCallbacks {
    onFontSizePreview: (size: number) => void;
    onFontSizeChange: (size: number) => void;
    onFontColorChange: (color: string) => void;
    onBgColorChange: (color: string) => void;
    onFontFamilyChange: (font: string) => void;
    onBookChange?: (index: number) => void;
}

// ── Font caching (shared across instances) ──
let _cachedFonts: { label: string; value: string }[] = [{ label: 'System Default', value: 'system' }];
let _fontsLoaded = false;

function preloadFonts(): Promise<void> {
    if (_fontsLoaded) return Promise.resolve();
    return new Promise((resolve) => {
        const raw = bridge.getSystemFonts();
        const json = (raw && typeof raw.then === 'function') ? raw : Promise.resolve(raw);
        Promise.resolve(json).then((fontsJson) => {
            try {
                const fonts = JSON.parse(fontsJson || '[]');
                if (fonts.length === 0) { resolve(); return; }
                const unique = [...new Set(fonts)].sort();
                _cachedFonts = [{ label: 'System Default', value: 'system' }];
                for (const font of unique) {
                    if (['sans', 'serif', 'cursive', 'fantasy', 'monospace', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace'].includes(font.toLowerCase())) continue;
                    const clean = font.replace(/\s*\[.*?\]\s*/g, '').trim();
                    const val = clean.replace(/\s+/g, '-');
                    _cachedFonts.push({ label: clean, value: val });
                }
                _fontsLoaded = true;
            } catch (_) {}
            resolve();
        });
    });
}

function getFontLabel(value: string): string {
    const match = _cachedFonts.find(f => f.value === value);
    return match ? match.label : 'System Default';
}

function buildFontStack(font: string): string {
    return font === 'system'
        ? "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
        : `'${font.replace(/-/g, ' ')}', sans-serif`;
}

// ── Per-book reader state (SQLite via bridge) ──
const _toolReaderStates = new Map<number, any>();
function defaultToolState(): any {
    return { files: [], files_detected: false, current_path: "", positions: {} };
}
async function loadToolState(bookId: number): Promise<any> {
    try {
        const parsed = JSON.parse(await bridge.getAudiobookReaderState(bookId));
        const state = {
            files: Array.isArray(parsed?.files) ? parsed.files : [],
            files_detected: parsed?.files_detected === true,
            current_path: String(parsed?.current_path || ""),
            positions: parsed?.positions && typeof parsed.positions === "object" ? parsed.positions : {},
        };
        _toolReaderStates.set(bookId, state);
        return state;
    } catch (_) {
        const state = defaultToolState();
        _toolReaderStates.set(bookId, state);
        return state;
    }
}
function toolState(bookId: number): any {
    return _toolReaderStates.get(bookId) || defaultToolState();
}
function saveToolState(bookId: number, state: any): void {
    _toolReaderStates.set(bookId, state);
    bridge.saveAudiobookReaderState(bookId, JSON.stringify(state));
    document.dispatchEvent(new CustomEvent("audiobook-reader-state-changed", {
        detail: { bookId, state },
    }));
}

// ── Dropdown state ──
let _dropdownEl: HTMLElement | null = null;
let _dropdownVisible = false;

export function mountBookToolsPanel(
    container: HTMLElement,
    book: any,
    epubRenderer: EpubRenderer | null,
    callbacks: BookToolsCallbacks,
    initialFontFamily: string = 'system',
    initialFontSize: number = 16
): void {
    const fontSize = epubRenderer?.getFontSize() || initialFontSize;

    container.innerHTML = `
        <div class="book-tools-panel">
            <div class="tools-row">
                <button class="tool-btn primary" id="tool-play-now">
                    <i class="fas fa-play"></i> Play Now
                </button>
                <button class="tool-btn" id="tool-transcribe" disabled title="Coming soon">
                    <i class="fas fa-microphone"></i> Transcribe
                </button>
                <label class="tool-checkbox" title="Coming soon">
                    <input type="checkbox" id="tool-transcribe-while-playing" disabled>
                    <span>Transcribe while playing</span>
                </label>
                <div style="margin-left:auto; display:flex; align-items:center; gap:6px;">
                    <button class="tool-font-btn" id="tool-book-select" style="min-width:120px; justify-content:space-between;">
                        <span id="tool-book-name">Select Book</span>
                        <i class="fas fa-chevron-down" style="font-size:10px; opacity:0.6;"></i>
                    </button>
                    <button id="tool-edit-books" title="Edit book files" style="background:none; border:none; color:var(--text-muted); cursor:pointer; font-size:calc(14px + var(--font-offset)); padding:4px 8px; display:flex; align-items:center; border-radius:4px; transition:color 0.15s;">
                        <i class="fas fa-pen"></i>
                    </button>
                </div>
            </div>
            <div class="tools-row">
                <div class="tool-control">
                    <label>Font:</label>
                    <button class="tool-font-btn" id="tool-font-family">
                        <span id="tool-font-name">${getFontLabel(initialFontFamily)}</span>
                        <i class="fas fa-chevron-down" style="font-size:10px; opacity:0.6;"></i>
                    </button>
                </div>
                <div class="tool-control">
                    <label>Size: <span id="font-size-value">${fontSize}px</span></label>
                    <input type="range" id="tool-font-size" min="10" max="20"
                           value="${fontSize}" step="0.5">
                </div>
                <div class="tool-control">
                    <label>Color:</label>
                    <div class="color-swatches" id="tool-font-colors">
                        <button data-color="#000000" title="Black"
                                style="background:#000000; border:1px solid #888;"></button>
                        <button data-color="#ffffff" title="White"
                                style="background:#ffffff; border:1px solid #888;"></button>
                        <button data-color="var(--accent)" title="Theme"
                                style="background:var(--accent);"></button>
                        <button data-color="custom" title="Custom"
                                style="background:transparent; border:1px dashed var(--border);">
                            <i class="fas fa-palette" style="font-size:10px; color:var(--text-muted);"></i>
                        </button>
                    </div>
                </div>
                <div class="tool-control">
                    <label>Background:</label>
                    <div class="color-swatches" id="tool-bg-colors">
                        <button data-color="#ffffff" title="White"
                                style="background:#ffffff; border:1px solid #888;"></button>
                        <button data-color="#000000" title="Black"
                                style="background:#000000;"></button>
                        <button data-color="var(--bg-dark)" title="Theme"
                                style="background:var(--bg-dark);"></button>
                        <button data-color="custom" title="Custom"
                                style="background:transparent; border:1px dashed var(--border);">
                            <i class="fas fa-palette" style="font-size:10px; color:var(--text-muted);"></i>
                        </button>
                    </div>
                </div>
            </div>
        </div>
    `;

    void wireEvents(container, book, epubRenderer, callbacks, initialFontFamily);

    // Preload fonts and update the label once they're available.
    // On first mount _cachedFonts only has the default entry, so
    // getFontLabel() would return "System Default" for any saved font.
    preloadFonts().then(() => {
        const nameEl = document.getElementById('tool-font-name');
        if (nameEl) nameEl.textContent = getFontLabel(initialFontFamily);
    });
}

async function wireEvents(
    container: HTMLElement,
    book: any,
    epubRenderer: EpubRenderer | null,
    callbacks: BookToolsCallbacks,
    initialFontFamily: string
): Promise<void> {
    // Play Now
    document.getElementById('tool-play-now')?.addEventListener('click', async () => {
        await loadBook(book.id);
    });

    // Book selector dropdown
    const bookSelectBtn = document.getElementById('tool-book-select');
    const bookNameEl = document.getElementById('tool-book-name');
    if (bookSelectBtn && bookNameEl) {
        // Load book files
        const reader = await loadToolState(book.id);
        let bookFiles = reader.files as { path: string; name: string }[];
        const wasDetected = reader.files_detected === true;
        if (bookFiles.length === 0 && !wasDetected && book.folder_path) {
            const detected = await bridge.listBookFiles(book.folder_path);
            if (detected.length > 0) {
                bookFiles = detected;
                reader.files = bookFiles;
            }
            reader.files_detected = true;
            saveToolState(book.id, reader);
            if (bookNameEl && bookFiles.length > 0) {
                bookNameEl.textContent = bookFiles[0].name;
            }
        } else if (bookFiles.length > 0) {
            bookNameEl.textContent = bookFiles[0].name;
        }

        const currentPath = reader.current_path as string;
        let currentIdx = bookFiles.findIndex(f => f.path === currentPath);
        if (currentIdx < 0) currentIdx = 0;

        // Set initial label to current file
        if (bookFiles.length > 0 && currentIdx >= 0) {
            bookNameEl.textContent = bookFiles[currentIdx].name;
        }

        bookSelectBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            showBookDropdownTools(bookSelectBtn, book, bookFiles, currentIdx, (newIdx) => {
                currentIdx = newIdx;
                if (bookNameEl) bookNameEl.textContent = bookFiles[newIdx].name;
                const state = toolState(book.id);
                state.current_path = bookFiles[newIdx].path;
                saveToolState(book.id, state);
                if (callbacks.onBookChange) callbacks.onBookChange(newIdx);
            });
        });
    }

    // Edit books button
    document.getElementById('tool-edit-books')?.addEventListener('click', () => {
        openBookFilesModalTools(book);
    });

    // Font family dropdown
    const fontBtn = document.getElementById('tool-font-family');
    if (fontBtn) {
        fontBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (_dropdownVisible) {
                hideDropdown();
            } else {
                showDropdown(fontBtn, callbacks, initialFontFamily);
            }
        });
    }

    // Font size slider - input for live preview, change for full re-paginate
    const fontSlider = document.getElementById('tool-font-size') as HTMLInputElement;
    const fontValue = document.getElementById('font-size-value');
    if (fontSlider) {
        fontSlider.addEventListener('input', () => {
            const size = parseInt(fontSlider.value);
            if (fontValue) fontValue.textContent = `${size}pt`;
            callbacks.onFontSizePreview(size);
        });
        fontSlider.addEventListener('change', () => {
            const size = parseInt(fontSlider.value);
            callbacks.onFontSizeChange(size);
        });
    }

    // Font color swatches
    const fontColors = document.getElementById('tool-font-colors');
    if (fontColors) {
        fontColors.querySelectorAll('button').forEach(btn => {
            btn.addEventListener('click', () => {
                const color = btn.getAttribute('data-color');
                if (!color) return;
                if (color === 'custom') {
                    const input = document.createElement('input');
                    input.type = 'color';
                    input.value = epubRenderer?.getFontColor() || '#ffffff';
                    input.addEventListener('change', () => {
                        callbacks.onFontColorChange(input.value);
                    });
                    input.click();
                } else {
                    callbacks.onFontColorChange(color);
                }
            });
        });
    }

    // Background color swatches
    const bgColors = document.getElementById('tool-bg-colors');
    if (bgColors) {
        bgColors.querySelectorAll('button').forEach(btn => {
            btn.addEventListener('click', () => {
                const color = btn.getAttribute('data-color');
                if (!color) return;
                if (color === 'custom') {
                    const input = document.createElement('input');
                    input.type = 'color';
                    input.value = epubRenderer?.getBackgroundColor() || '#1a1a1a';
                    input.addEventListener('change', () => {
                        callbacks.onBgColorChange(input.value);
                    });
                    input.click();
                } else {
                    callbacks.onBgColorChange(color);
                }
            });
        });
    }
}

// ── Font dropdown ──

function showDropdown(anchor: HTMLElement, callbacks: BookToolsCallbacks, currentFont: string): void {
    hideDropdown();

    preloadFonts();

    const dropdown = document.createElement('div');
    dropdown.className = 'lyrics-font-dropdown';

    for (const font of _cachedFonts) {
        const item = document.createElement('div');
        item.className = 'lyrics-font-option';
        item.style.cssText = 'padding:6px 12px; cursor:pointer; font-size:calc(13px + var(--font-offset)); color:var(--text-main);';
        if (font.value === currentFont) {
            item.style.color = 'var(--accent)';
            item.style.fontWeight = '600';
        }
        item.textContent = font.label;
        item.style.fontFamily = font.value === 'system'
            ? '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
            : `'${font.value}', sans-serif`;

        // Live hover preview - apply to all book page content divs
        item.addEventListener('mouseenter', () => {
            const fontStack = font.value === 'system'
                ? '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
                : `'${font.label}', sans-serif`;
            document.querySelectorAll<HTMLElement>('.book-page-content').forEach(el => {
                el.style.fontFamily = fontStack;
            });
        });
        item.addEventListener('mouseleave', () => {
            document.querySelectorAll<HTMLElement>('.book-page-content').forEach(el => {
                el.style.fontFamily = '';
            });
        });

        // Select on click
        item.addEventListener('click', (e) => {
            e.stopPropagation();
            callbacks.onFontFamilyChange(font.value);
            const nameEl = document.getElementById('tool-font-name');
            if (nameEl) nameEl.textContent = font.label;
            hideDropdown();
        });

        dropdown.appendChild(item);
    }

    // Position dropdown above the anchor, aligned left
    const rect = anchor.getBoundingClientRect();
    dropdown.style.cssText = `position:fixed; left:${rect.left}px; bottom:${window.innerHeight - rect.top + 4}px; background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; padding:4px 0; z-index:10; min-width:160px; max-height:300px; overflow-y:auto; box-shadow:0 4px 12px rgba(0,0,0,0.3);`;
    document.body.appendChild(dropdown);
    _dropdownEl = dropdown;
    _dropdownVisible = true;

    // Apply custom scrollbar
    import('../ui/scrollbar.js').then(m => m.applyScrollbar(dropdown));

    // Close on outside click
    let _mouseDownOutside = false;
    const closeHandler = (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        if (target.closest('.book-tools-panel') || target.closest('.aria-scrollbar')) return;
        if (dropdown.contains(target)) return;
        if (e.type === 'mousedown') _mouseDownOutside = true;
        else if (e.type === 'click' && _mouseDownOutside) {
            _mouseDownOutside = false;
            if (_dropdownVisible) hideDropdown();
            document.removeEventListener('mousedown', closeHandler);
            document.removeEventListener('click', closeHandler);
        }
    };
    setTimeout(() => {
        document.addEventListener('mousedown', closeHandler);
        document.addEventListener('click', closeHandler);
    }, 0);
}

function hideDropdown(): void {
    if (_dropdownEl) {
        _dropdownEl.style.display = 'none';
        _dropdownEl.remove();
        _dropdownEl = null;
    }
    _dropdownVisible = false;
}

// ── Book Selector Dropdown (Tools Panel) ──

let _toolsDropdownEl: HTMLElement | null = null;
let _toolsDropdownVisible = false;

function showBookDropdownTools(
    anchor: HTMLElement,
    book: any,
    bookFiles: { path: string; name: string }[],
    currentIndex: number,
    onSelect: (idx: number) => void
): void {
    hideBookDropdownTools();

    const dropdown = document.createElement('div');
    dropdown.className = 'lyrics-font-dropdown';

    for (let i = 0; i < bookFiles.length; i++) {
        const file = bookFiles[i];
        const item = document.createElement('div');
        item.className = 'lyrics-font-option';
        item.style.cssText = 'padding:6px 12px; cursor:pointer; font-size:calc(13px + var(--font-offset)); color:var(--text-main); display:flex; align-items:center; gap:8px;';
        if (i === currentIndex) {
            item.style.color = 'var(--accent)';
            item.style.fontWeight = '600';
        }
        item.innerHTML = `<i class="fas fa-book" style="font-size:12px; opacity:0.6;"></i> ${escHtml(file.name)}`;

        item.addEventListener('click', (e) => {
            e.stopPropagation();
            onSelect(i);
            hideBookDropdownTools();
        });

        dropdown.appendChild(item);
    }

    const rect = anchor.getBoundingClientRect();
    dropdown.style.cssText = `position:fixed; left:${rect.left}px; bottom:${window.innerHeight - rect.top + 4}px; background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; padding:4px 0; z-index:10; min-width:160px; max-height:300px; overflow-y:auto; box-shadow:0 4px 12px rgba(0,0,0,0.3);`;
    document.body.appendChild(dropdown);
    _toolsDropdownEl = dropdown;
    _toolsDropdownVisible = true;

    import('../ui/scrollbar.js').then(m => m.applyScrollbar(dropdown));

    let _mouseDownOutside = false;
    const closeHandler = (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        if (dropdown.contains(target)) return;
        if (e.type === 'mousedown') _mouseDownOutside = true;
        else if (e.type === 'click' && _mouseDownOutside) {
            _mouseDownOutside = false;
            if (_toolsDropdownVisible) hideBookDropdownTools();
            document.removeEventListener('mousedown', closeHandler);
            document.removeEventListener('click', closeHandler);
        }
    };
    setTimeout(() => {
        document.addEventListener('mousedown', closeHandler);
        document.addEventListener('click', closeHandler);
    }, 0);
}

function hideBookDropdownTools(): void {
    if (_toolsDropdownEl) {
        _toolsDropdownEl.style.display = 'none';
        _toolsDropdownEl.remove();
        _toolsDropdownEl = null;
    }
    _toolsDropdownVisible = false;
}

function _saveBookFilesTools(book: any, bookFiles: { path: string; name: string }[]): void {
    const state = toolState(book.id);
    state.files = bookFiles;
    if (!bookFiles.some(f => f.path === state.current_path)) {
        state.current_path = bookFiles.length > 0 ? bookFiles[0].path : '';
    }
    saveToolState(book.id, state);
}

function openBookFilesModalTools(book: any): void {
    const modal = document.getElementById('book-files-modal') as HTMLElement;
    if (!modal) return;

    const listEl = document.getElementById('book-files-list');
    if (!listEl) return;

    const initial = toolState(book.id);
    let bookFiles = initial.files as { path: string; name: string }[];
    const wasDetected2 = initial.files_detected === true;
    if (bookFiles.length === 0 && !wasDetected2 && book.folder_path) {
        bridge.listBookFiles(book.folder_path).then((detected: { path: string; name: string }[]) => {
            if (detected.length > 0) {
                bookFiles = detected;
                _saveBookFilesTools(book, bookFiles);
            }
            const state = toolState(book.id);
            state.files_detected = true;
            saveToolState(book.id, state);
            renderBookFilesListModal(listEl, bookFiles, book);
        });
    } else {
        renderBookFilesListModal(listEl, bookFiles, book);
    }

    modal.style.display = 'flex';

    document.getElementById('book-files-close')?.addEventListener('click', () => {
        modal.style.display = 'none';
    });
    document.getElementById('book-files-cancel')?.addEventListener('click', () => {
        modal.style.display = 'none';
    });

    document.getElementById('book-files-add')?.addEventListener('click', async () => {
        const path = await bridge.pickBookFile();
        if (path) {
            const fileName = path.split('/').pop()?.replace(/\.[^.]+$/, '') || 'Book';
            bookFiles.push({ path, name: fileName });
            _saveBookFilesTools(book, bookFiles);
            renderBookFilesListModal(listEl, bookFiles, book);
        }
    });

    document.getElementById('book-files-save')?.addEventListener('click', () => {
        const items = listEl.querySelectorAll('[data-file-index]');
        const newFiles: { path: string; name: string }[] = [];
        items.forEach((item) => {
            const idx = parseInt(item.getAttribute('data-file-index') || '0', 10);
            const input = item.querySelector('input') as HTMLInputElement;
            if (input && bookFiles[idx]) {
                newFiles.push({ path: bookFiles[idx].path, name: input.value.trim() || bookFiles[idx].name });
            }
        });
        bookFiles = newFiles;
        _saveBookFilesTools(book, bookFiles);
        modal.style.display = 'none';
    });

    closeOnOutsideClick(modal, () => {
        modal.style.display = 'none';
    });
}

function renderBookFilesListModal(container: HTMLElement, bookFiles: { path: string; name: string }[], book: any): void {
    container.innerHTML = '';
    bookFiles.forEach((file, idx) => {
        const row = document.createElement('div');
        row.setAttribute('data-file-index', String(idx));
        row.style.cssText = 'display:flex; align-items:center; gap:8px; padding:8px; margin-bottom:4px; background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; cursor:grab;';
        row.draggable = true;
        row.innerHTML = `
            <i class="fas fa-grip-vertical" style="color:var(--text-muted); cursor:grab;"></i>
            <input type="text" value="${escHtml(file.name)}" style="flex:1; background:var(--bg-panel); border:1px solid var(--border); border-radius:4px; padding:4px 8px; color:var(--text-main); font-size:calc(13px + var(--font-offset));">
            <button class="icon-btn" title="Remove" style="color:var(--text-muted); cursor:pointer; padding:4px;"><i class="fas fa-times"></i></button>
        `;

        row.querySelector('.icon-btn')?.addEventListener('click', () => {
            bookFiles.splice(idx, 1);
            _saveBookFilesTools(book, bookFiles);
            renderBookFilesListModal(container, bookFiles, book);
        });

        row.addEventListener('dragstart', (e) => {
            e.dataTransfer?.setData('text/plain', String(idx));
            row.style.opacity = '0.5';
        });
        row.addEventListener('dragend', () => { row.style.opacity = '1'; });
        row.addEventListener('dragover', (e) => { e.preventDefault(); row.style.borderColor = 'var(--accent)'; });
        row.addEventListener('dragleave', () => { row.style.borderColor = 'var(--border)'; });
        row.addEventListener('drop', (e) => {
            e.preventDefault();
            row.style.borderColor = 'var(--border)';
            const fromIdx = parseInt(e.dataTransfer?.getData('text/plain') || '-1', 10);
            if (fromIdx >= 0 && fromIdx !== idx) {
                const item = bookFiles.splice(fromIdx, 1)[0];
                bookFiles.splice(idx, 0, item);
                _saveBookFilesTools(book, bookFiles);
                renderBookFilesListModal(container, bookFiles, book);
            }
        });

        container.appendChild(row);
    });
}
