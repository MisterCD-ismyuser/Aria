// ── Book Reader - renders HTML directly with 2-page spread and page-turn animation ──

import * as bridge from '../../bridge.js';
import * as config from '../../config.js';
import { getCachedPages, setCachedPages, invalidateBookCache } from './book-cache.js';
import { showContextMenu, hideContextMenu } from './context-menu.js';
import { escHtml, formatDuration, localUrl } from './shared.js';
import { PageTurn } from './page-turn.js';
import { BookSync, type PageBoundary } from './book-sync.js';
import { mountBookToolsPanel } from './book-tools-panel.js';
import { getAudiobookState, subscribeAudiobook } from '../player/audiobook-queue.ts';
import { loadBook, playChapter, togglePlayPause, seekChapter } from '../player/audiobook-queue-actions.ts';
import { isLyricsVisible, setLyricsVisible } from './lyrics-overlay.ts';

let _currentBookId: number | null = null;
let _currentPage = 0;
let _totalPages = 0;
let _bookFormat = '';
let _bookPath = '';
let _book: any = null;
let _pageTurn: PageTurn | null = null;
let _bookSync: BookSync | null = null;
let _htmlChapters: string[] = [];
let _htmlPages: string[] = [];
let _chapterPages: (string[] | null)[] = [];
let _atomCache: { html: string; hasImage: boolean }[][] = [];
let _resizeObserver: ResizeObserver | null = null;

// Debounce state for font resize tracking. When the user is actively
// resizing font size/family, we lock onto the current fingerprint so
// rapid reflows don't drift. The highlight shows which paragraph is locked.
let _lockedParaId = '';
let _highlightEl: HTMLElement | null = null;
let _highlightTimer: ReturnType<typeof setTimeout> | null = null;

// Save position on app/window close while reader is open
function _onBeforeUnload(): void {
    _saveCurrentPosition();
    _flushReaderState();
}

function _flushReaderState(): void {
    if (_readerStateTimer) { clearTimeout(_readerStateTimer); _readerStateTimer = null; }
    if (_currentBookId) {
        bridge.saveAudiobookReaderState(_currentBookId, JSON.stringify(_readerState));
    }
}

// ── Position save helper (called on page turn, app close, reader cleanup) ──

function _saveCurrentPosition(): void {
    if (!_currentBookId || _htmlPages.length === 0 || _bookFormat !== 'html') return;
    const leftPageHtml = _htmlPages[_currentPage] || '';
    const fp = getFirstParagraphId(leftPageHtml);
    if (!fp) return;
    // Rotate auto1 → auto2
    const prev = readSlot('auto1');
    if (prev.fp) writeSlot('auto2', prev.fp);
    writeSlot('auto1', fp);
    scheduleReaderStateSave();
}

// Bookmark panel state
let _bookmarkPanelOpen = false;
let _selectedBookmarkId: number | null = null;
let _bookmarkNotesTimer: ReturnType<typeof setTimeout> | null = null;
let _bookmarkPanelEl: HTMLElement | null = null;

// Book selector state
let _bookFiles: { path: string; name: string }[] = [];
let _currentFileIndex = 0;

// Per-book reader state, persisted in SQLite via the bridge.
let _readerState: {
    files: { path: string; name: string }[];
    files_detected: boolean;
    current_path: string;
    positions: Record<string, Record<string, { fp: string; time: number }>>;
} = { files: [], files_detected: false, current_path: "", positions: {} };
let _readerStateTimer: ReturnType<typeof setTimeout> | null = null;

document.addEventListener("audiobook-reader-state-changed", (event: Event) => {
    const detail = (event as CustomEvent).detail;
    if (!_currentBookId || !detail || Number(detail.bookId) !== _currentBookId) return;
    const state = detail.state;
    if (!state || typeof state !== "object") return;
    if (Array.isArray(state.files)) _readerState.files = state.files;
    if (typeof state.current_path === "string") _readerState.current_path = state.current_path;
});

function scheduleReaderStateSave(): void {
    if (!_currentBookId) return;
    if (_readerStateTimer) clearTimeout(_readerStateTimer);
    _readerStateTimer = setTimeout(() => {
        _readerStateTimer = null;
        if (_currentBookId) {
            bridge.saveAudiobookReaderState(_currentBookId, JSON.stringify(_readerState));
        }
    }, 250);
}

// Single source of truth for reading preferences. These are baked into
// refreshHtmlPagination()/renderHtmlPage() BEFORE layout/measurement
// happens (not mutated afterward), because changing font-size after the
// fact caused a second, out-of-sync measurement pass - that was the
// "everything falls apart" bug when adjusting text size.
function normalizeBookFontColor(color: string): string {
    // Older builds stored the accent color for the "Theme" swatch. Map it to
    // the theme text color so light/dark themes get readable black/white text.
    return color === 'var(--accent)' ? 'var(--text-main)' : color;
}

let _fontSizePx = config.get('audiobook_font_size', 12) as number;
let _fontColor = normalizeBookFontColor(config.get('audiobook_font_color', '') as string);
let _bgColor = config.get('audiobook_bg_color', '') as string;
let _fontFamily = config.get('audiobook_font_family', 'system') as string;

function buildBookFontStack(font: string): string {
    return font === 'system'
        ? "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
        : `'${font.replace(/-/g, ' ')}', sans-serif`;
}

/** Leave the reader when navigating away from the Audiobooks route.
 *  Returns the book id so the caller can restore the detail view. */
export function leaveBookReader(): number | null {
    if (!_currentBookId) return null;
    const bookId = _currentBookId;
    cleanup();
    return bookId;
}

export async function openBookReader(bookId: number): Promise<void> {
    // Clean up previous reader state if re-entering
    cleanup();

    // Re-read config here (not at module init) because config loads
    // asynchronously after bridge-ready - module-level values would be defaults.
    _fontSizePx = config.get('audiobook_font_size', 12) as number;
    const storedFontColor = config.get('audiobook_font_color', '') as string;
    _fontColor = normalizeBookFontColor(storedFontColor);
    if (_fontColor !== storedFontColor) config.set('audiobook_font_color', _fontColor);
    _bgColor = config.get('audiobook_bg_color', '') as string;
    _fontFamily = config.get('audiobook_font_family', 'system') as string;

    _currentBookId = bookId;

    const bookRaw = await bridge.getAudiobook(bookId);
    _book = JSON.parse(bookRaw || 'null');
    if (!_book) return;

    try {
        const parsed = JSON.parse(await bridge.getAudiobookReaderState(bookId));
        _readerState = {
            files: Array.isArray(parsed?.files) ? parsed.files : [],
            files_detected: parsed?.files_detected === true,
            current_path: String(parsed?.current_path || ""),
            positions: parsed?.positions && typeof parsed.positions === "object" ? parsed.positions : {},
        };
    } catch (_) {
        _readerState = { files: [], files_detected: false, current_path: "", positions: {} };
    }

    // Load book files list (auto-detect if empty)
    const storedFiles = _readerState.files;
    const wasDetected = _readerState.files_detected;
    if (storedFiles.length > 0) {
        _bookFiles = storedFiles;
    } else if (!wasDetected && _book.folder_path) {
        // Auto-detect from folder (first time only)
        const detected = await bridge.listBookFiles(_book.folder_path);
        if (detected.length > 0) {
            _bookFiles = detected;
            _readerState.files = _bookFiles;
        }
        _readerState.files_detected = true;
        scheduleReaderStateSave();
    }
    // Find current file index
    const currentPath = _readerState.current_path;
    _currentFileIndex = _bookFiles.findIndex(f => f.path === currentPath);
    if (_currentFileIndex < 0) _currentFileIndex = 0;

    const section = document.getElementById('section-audiobooks');
    if (!section) return;

    // Remove bottom padding for full-height reader
    section.classList.add('reader-active');

    if (_bookFiles.length === 0) {
        section.innerHTML = renderReaderHTML(_book);
        const content = document.getElementById('reader-content');
        if (content) {
            content.innerHTML = '<div style="display:flex; align-items:center; justify-content:center; height:100%; color:var(--text-muted); font-size:calc(16px + var(--font-offset));">No book files available. Add files in the book details page.</div>';
        }
        wireControls(_book);
        return;
    }

    section.innerHTML = renderReaderHTML(_book);

    // Collapse queue panel if setting is enabled
    if (config.get('audiobook_collapse_queue', true)) {
        const np = document.querySelector<HTMLElement>('.now-playing-panel');
        if (np) np.classList.add('reader-queue-collapsed');
        document.addEventListener('mousemove', _onReaderMouseMove);
    }

    // Cached HTML - check if valid
    const cachedHtml = await bridge.getBookEpubPath(bookId, _currentFileIndex);
    const customPath = _readerState.current_path;
    const bookFilePath = customPath || await bridge.getBookForAudiobook(bookId, _currentFileIndex);

    if (cachedHtml && bookFilePath) {
        const cacheValid = await bridge.isBookCacheValid(bookId, bookFilePath, _currentFileIndex);
        if (cacheValid) {
            await loadHtml(cachedHtml);
        } else {
            bridge.startBookConversionPriority(bookId, bookFilePath, _currentFileIndex);
            await loadTextFallback(bookFilePath);
        }
    } else if (bookFilePath) {
        // No cache yet - start conversion
        bridge.startBookConversionPriority(bookId, bookFilePath, _currentFileIndex);
        await loadTextFallback(bookFilePath);
    } else {
        showNoBookFile();
    }

    wireControls(_book);
    window.addEventListener('beforeunload', _onBeforeUnload);
}

function renderReaderHTML(book: any): string {
    return `
        <div style="display:flex; flex-direction:column; flex:1; background:var(--bg-dark);">
            <div style="display:flex; align-items:center; gap:12px; padding:12px 24px; border-bottom:1px solid var(--border); flex-shrink:0; position:relative;">
                <button id="reader-back" style="background:none; border:none; color:var(--accent); cursor:pointer; font-size: calc(15px + var(--font-offset)); padding:0; display:flex; align-items:center; gap:4px; text-shadow:var(--text-shadow);">
                    <i class="fas fa-chevron-left"></i> Back
                </button>
                <div style="flex:1; min-width:0;">
                    <div style="font-size: calc(16px + var(--font-offset)); font-weight:600; color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(book.title)}</div>
                    <div style="font-size: calc(12px + var(--font-offset)); color:var(--text-muted);">${escHtml(book.author || 'Unknown Author')}</div>
                </div>
                <span id="reader-page-info" style="position:absolute; left:50%; transform:translateX(-50%); font-size: calc(13px + var(--font-offset)); color:var(--text-muted);">Page 0 / 0</span>
                <button id="reader-bookmark" title="Bookmarks" style="background:none; border:none; color:var(--text-muted); cursor:pointer; font-size:calc(16px + var(--font-offset)); padding:4px 8px; display:flex; align-items:center; gap:4px; border-radius:4px; transition:color 0.15s;">
                    <i class="fas fa-bookmark" id="reader-bookmark-icon"></i>
                </button>
            </div>

            <div id="reader-content" style="flex:1; display:flex; align-items:center; justify-content:center; overflow:hidden; position:relative; min-height:0;">
                <div id="reader-loading" style="text-align:center; color:var(--text-muted);">
                    <i class="fas fa-book-open" style="font-size:48px; opacity:0.3; margin-bottom:16px;"></i>
                    <div style="font-size:14px;">Loading book...</div>
                </div>
                <div id="reader-html-pages" class="book-css-scope" style="display:none; width:100%; height:100%; position:relative; overflow:hidden;">
                    <div id="html-left-current" class="reader-page-col reader-page-col-left" style="position:absolute; left:0; top:0; width:50%; height:100%; overflow:hidden;"></div>
                    <div id="html-right-current" class="reader-page-col reader-page-col-right" style="position:absolute; left:50%; top:0; width:50%; height:100%; overflow:hidden;"></div>
                    <div id="html-left-next" style="position:absolute; left:0; top:0; width:50%; height:100%; overflow:hidden;"></div>
                    <div id="html-right-next" style="position:absolute; left:50%; top:0; width:50%; height:100%; overflow:hidden;"></div>
                </div>
            </div>

            <div style="display:flex; align-items:center; padding:4px 24px; border-top:1px solid var(--border); flex-shrink:0; gap:12px;">
                <button id="reader-prev" class="icon-btn" title="Previous Page" style="flex-shrink:0;"><i class="fas fa-chevron-left"></i></button>
                <div style="flex:1; display:flex; justify-content:center;">
                    <input type="range" id="reader-page-slider" min="0" max="100" value="0" style="width:66%; height:4px; accent-color:var(--accent);">
                </div>
                <button id="reader-next" class="icon-btn" title="Next Page" style="flex-shrink:0;"><i class="fas fa-chevron-right"></i></button>
            </div>

            <div id="reader-tools-panel"></div>
        </div>
    `;
}

let _bookCssText = '';

const PAGE_PADDING = 16;

/**
 * CSS for the page content box, used IDENTICALLY by both the real render
 * (renderHtmlPage) and the measurement probe (splitContentIntoPages).
 * This used to be duplicated ad hoc in two places - padding only existed
 * as an inline style on the real render, never in the probe - so the
 * probe was measuring against more vertical space than the render
 * actually had, and the last line of text would get clipped by the
 * render pane's overflow:hidden. A single shared definition makes that
 * class of bug structurally impossible: there's nowhere left for the two
 * to drift apart.
 */
function scopedBookCss(): string {
    return `.book-css-scope {\n${_bookCssText}\n}`;
}

function pageBoxCss(pageHeight: number): string {
    return `
        .book-page-content {
            box-sizing: border-box;
            padding: ${PAGE_PADDING}px;
            line-height: 1.6;
        }
.book-page-content img {
    max-width: 100% !important;
    max-height: ${Math.floor(pageHeight * 0.85)}px !important;
    height: auto !important;
    width: auto !important;
    object-fit: contain;
    display: block;
    margin: 0 auto;
    cursor: zoom-in;
}
        .book-page-content h1, .book-page-content h2, .book-page-content h3 {
            margin-top: 0;
        }
        .book-page-content p { orphans: 2; widows: 2; }
        /* Fallback font-size rules - applied even if style.css fails to load.
           Inline styles from the converter take precedence over these. */
        .book-page-content .aria1 { font-family: serif; line-height: 1.5; margin: 0; }
        .book-page-content .aria5 { font-weight: bold; font-size: 1.5em; margin-top: 1.5em; margin-bottom: 0.5em; }
        .book-page-content .aria6 { font-weight: bold; font-size: 1.2em; }
        .book-page-content .aria13 { font-weight: bold; font-size: 1.3em; margin-top: 1.5em; margin-bottom: 0.5em; }
        .book-page-content .aria14 { font-size: 1.15em; }
        .book-page-content .aria18 { text-decoration: underline; color: inherit; }
    `;
}

async function loadHtml(htmlPath: string): Promise<void> {
    const t0 = performance.now();
    const loadingEl = document.getElementById('reader-loading');
    const htmlContainer = document.getElementById('reader-html-pages');

    if (!htmlContainer) return;

    try {
        const fileUrl = new URL(localUrl(htmlPath), window.location.href).toString();
        const response = await fetch(fileUrl, { cache: 'no-store' });
        const rawHtml = await response.text();
        const t1 = performance.now();
        console.log(`[aria-player] [perf] fetch html: ${(t1 - t0).toFixed(0)}ms`);

        // Parse it as a real document instead of treating it as a raw string.
        // This matters: when a full "<html><head><link rel=stylesheet ...>
        // ...</head><body>...</body></html>" string is assigned to a div's
        // innerHTML, browsers drop the <head> (and its stylesheet link)
        // entirely - that's why none of Calibre's calibreN classes were
        // ever actually styled. Using DOMParser lets us grab the stylesheet
        // href explicitly and fetch/inline it ourselves.
        const parsed = new DOMParser().parseFromString(rawHtml, 'text/html');
        const baseDir = htmlPath.substring(0, htmlPath.lastIndexOf('/') + 1);
        const baseUrl = new URL(localUrl(baseDir), window.location.href).toString();
        const t2 = performance.now();
        console.log(`[aria-player] [perf] parse dom: ${(t2 - t1).toFixed(0)}ms`);

        // Book files are untrusted HTML. Strip active content before the
        // body is serialized and injected: scripts, embedded-object tags,
        // event-handler attributes, and script-capable URL schemes. The count
        // drives a once-per-book "cleaned for safety" notice.
        let removedActive = sanitizeBookBody(parsed.body);
        const t1b = performance.now();
        console.log(`[aria-player] [perf] sanitize book: ${(t1b - t2).toFixed(0)}ms`);

        const rewriteRelative = (raw: string): string =>
            raw.replace(/((?:src|href)=["'])(?!https?:\/\/|data:|\/|#)([^"']+)(["'])/gi,
                (_m, pre, relPath, post) => `${pre}${baseUrl}${relPath.split('/').map((s: string) => encodeURIComponent(s)).join('/')}${post}`);

        // Fetch and inline the stylesheet(s) linked from <head>.
        _bookCssText = '';
        const linkEls = Array.from(parsed.head.querySelectorAll('link[rel="stylesheet"]'));
        for (const link of linkEls) {
            const href = link.getAttribute('href');
            if (!href) continue;
            try {
                const cssUrl = /^https?:\/\//i.test(href) ? href : `${baseUrl}${href.split('/').map(s => encodeURIComponent(s)).join('/')}`;
                const cssResp = await fetch(cssUrl);
                if (cssResp.ok) {
                    let cssText = await cssResp.text();
                    // Strip @import/expression()/external url() and font-face
                    // blocks before inlining.
                    const cssRes = sanitizeBookCss(cssText);
                    if (cssRes.active) removedActive += cssRes.active ? 1 : 0;
                    cssText = cssRes.css;
                    // The CSS itself may reference fonts/images with relative
                    // url(...) paths - rewrite those too.
                    cssText = cssText.replace(/url\((['"]?)(?!https?:\/\/|data:|\/)([^'")]+)\1\)/gi,
                        (_m, quote, relPath) => `url(${quote}${baseUrl}${relPath.split('/').map((s: string) => encodeURIComponent(s)).join('/')}${quote})`);
                    _bookCssText += cssText + '\n';
                }
            } catch (e) {
                console.warn('[BookReader] Failed to fetch stylesheet', href, e);
            }
        }
        showBookCleanedNotice(removedActive);

        if (!_bookCssText) {
            console.log('[aria-player] [BookReader] style.css failed to load - fallback CSS in pageBoxCss will apply');
        }
        const t3 = performance.now();
        console.log(`[aria-player] [perf] css fetch + inline: ${(t3 - t2).toFixed(0)}ms`);

        // Body content only, with relative src/href rewritten to absolute /local URLs.
        // Inject unique paragraph IDs into every element before serializing to HTML.
        // WARNING: Do NOT re-run labeling during chapter parsing or page rendering -
        // IDs are baked in here and preserved through cloneNode(true) downstream.
        let paraCounter = 0;
        const BLOCK_LABEL_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'FIGURE', 'BLOCKQUOTE', 'DIV', 'TD', 'TH']);
        function walkAndLabelBlock(node: Node): void {
            if (node.nodeType === Node.ELEMENT_NODE) {
                const el = node as Element;
                if (BLOCK_LABEL_TAGS.has(el.tagName)) {
                    el.setAttribute('data-aria-para', String(paraCounter++));
                }
            }
            for (const child of Array.from(node.childNodes)) {
                walkAndLabelBlock(child);
            }
        }
        walkAndLabelBlock(parsed.body);
        const t4 = performance.now();
        console.log(`[aria-player] [perf] label elements: ${(t4 - t3).toFixed(0)}ms (${paraCounter} labels)`);

        const bodyHtml = rewriteRelative(parsed.body.innerHTML);
        const t5 = performance.now();
        console.log(`[aria-player] [perf] rewrite urls: ${(t5 - t4).toFixed(0)}ms`);

        const chapters = splitHtmlIntoChapters(bodyHtml, parsed.body.children);
        _htmlChapters = chapters;
        _bookFormat = 'html';
        _bookPath = htmlPath;

        // Use the 4-div HTML pages container
        const htmlPages = document.getElementById('reader-html-pages');
        if (!htmlPages) return;

        // Dimension calculations rely on clientHeight/clientWidth, but
        // #reader-html-pages starts as display:none (via renderReaderHTML).
        // Use #reader-content (the visible parent) instead - both share the
        // same flex:1 area, so their dimensions after display:block are
        // identical. Using hidden-element dimensions gives 0x0 and produces
        // garbage pagination (e.g. max-height: 0px in pageBoxCss).
        const content = document.getElementById('reader-content');
        const pageHeight = content ? content.clientHeight : htmlPages.clientHeight;
        const pageWidth = (content ? Math.floor(content.clientWidth / 2) : 0) || Math.floor(htmlPages.clientWidth / 2);

        htmlPages.innerHTML = '';
        htmlPages.innerHTML = `
            <style id="book-style">${scopedBookCss()}\n${pageBoxCss(pageHeight)}</style>
            <div id="html-left-current" class="reader-page-col reader-page-col-left" style="position:absolute; left:0; top:0; width:50%; height:100%; overflow:hidden;"></div>
            <div id="html-right-current" class="reader-page-col reader-page-col-right" style="position:absolute; left:50%; top:0; width:50%; height:100%; overflow:hidden;"></div>
            <div id="html-left-next" style="position:absolute; left:0; top:0; width:50%; height:100%; overflow:hidden;"></div>
            <div id="html-right-next" style="position:absolute; left:50%; top:0; width:50%; height:100%; overflow:hidden;"></div>
        `;
        htmlPages.style.display = 'block';

        // Flatten all chapters to atoms (cheap - no layout)
        _atomCache = chapters.map(ch => flattenToAtoms(ch));
        _chapterPages = new Array(chapters.length).fill(null);

        // Paginate all chapters serially - single-pass measurement is fast
        const progressEl = document.getElementById('reader-loading');
        if (progressEl) progressEl.innerHTML = '<div style="font-size:14px; color:var(--text-muted);">Loading Book…</div>';
        const t6 = performance.now();
        for (let i = 0; i < chapters.length; i++) {
            await ensureChapter(i, pageWidth, pageHeight);
        }
        _totalPages = _htmlPages.length;
        const t7 = performance.now();
        console.log(`[aria-player] [perf] paginate: ${(t7 - t6).toFixed(0)}ms (${_totalPages} pages, ${chapters.length} chapters)`);

        // Restore saved reading position
        if (_currentBookId) {
            const bookmarkOnly = config.get('audiobook_bookmark_only', false) as boolean;
            const slots = [
                readSlot('auto1'),
                readSlot('auto2'),
                readSlot('bookmark'),
            ].filter(s => s.fp);

            if (bookmarkOnly) {
                // Sort by page position - furthest first
                slots.sort((a, b) => {
                    const pageA = findPageById(_htmlPages, a.fp);
                    const pageB = findPageById(_htmlPages, b.fp);
                    return (pageB >= 0 ? pageB : -1) - (pageA >= 0 ? pageA : -1);
                });
            } else {
                slots.sort((a, b) => b.time - a.time);
            }

            for (const slot of slots) {
                const savedPage = findPageById(_htmlPages, slot.fp);
                if (savedPage >= 0) {
                    _currentPage = savedPage;
                    if (_currentPage % 2 !== 0) _currentPage = Math.max(0, _currentPage - 1);
                    _lockedParaId = slot.fp;
                    break;
                }
            }
        }

        const leftCurrent = document.getElementById('html-left-current');
        const rightCurrent = document.getElementById('html-right-current');
        const leftNext = document.getElementById('html-left-next');
        const rightNext = document.getElementById('html-right-next');

        // Render pages at the restored position (not hardcoded 0-3)
        if (leftCurrent) renderHtmlPage(leftCurrent, _htmlPages[_currentPage] || '');
        if (rightCurrent) renderHtmlPage(rightCurrent, _htmlPages[_currentPage + 1] || '');
        if (leftNext) renderHtmlPage(leftNext, _htmlPages[_currentPage + 2] || '');
        if (rightNext) renderHtmlPage(rightNext, _htmlPages[_currentPage + 3] || '');

        // Set up PageTurn animation AFTER position restoration
        _pageTurn = new PageTurn({
            animationDuration: 300,
            container: htmlPages,
            leftCurrent: leftCurrent!,
            rightCurrent: rightCurrent!,
            leftNext: leftNext!,
            rightNext: rightNext!,
        });
        _pageTurn.setTotalPages(_totalPages);
        _pageTurn.setCurrentPage(_currentPage);

        // Intercept internal book links (e.g. <a href="#aria_link-5">)
        // and open external links in the system browser.
        // Also handle image zoom on click.
        htmlPages.addEventListener('click', (e: MouseEvent) => {
            // Image zoom - skip in bookmark placement mode
            if (!_bookmarkPlacementMode) {
                const img = (e.target as HTMLElement).closest('img');
                if (img) {
                    e.preventDefault();
                    e.stopPropagation();
                    showImageZoom(img);
                    return;
                }
            }

            const anchor = (e.target as HTMLElement).closest('a');
            if (!anchor) return;
            const href = anchor.getAttribute('href');
            if (!href) return;

            // External links - open in system browser
            if (href.startsWith('http://') || href.startsWith('https://')) {
                e.preventDefault();
                e.stopPropagation();
                bridge.openExternalUrl(href);
                return;
            }

            // Internal book links
            if (!href.startsWith('#')) return;
            e.preventDefault();
            e.stopPropagation();
            const targetId = href.slice(1);
            const targetPage = findPageByElementId(_htmlPages, targetId);
            if (targetPage >= 0) {
                _currentPage = targetPage;
                if (_currentPage % 2 !== 0) _currentPage = Math.max(0, _currentPage - 1);
                if (leftCurrent) renderHtmlPage(leftCurrent, _htmlPages[_currentPage] || '');
                if (rightCurrent) renderHtmlPage(rightCurrent, _htmlPages[_currentPage + 1] || '');
                if (leftNext) renderHtmlPage(leftNext, _htmlPages[_currentPage + 2] || '');
                if (rightNext) renderHtmlPage(rightNext, _htmlPages[_currentPage + 3] || '');
                updatePageInfo();
                if (_pageTurn) _pageTurn.setCurrentPage(_currentPage);
            }
        });

        // Rebuild pagination on resize, preserving reading position by
        // fraction (page count changes whenever pane size changes).
        let resizeTimer: ReturnType<typeof setTimeout> | null = null;
        if (_resizeObserver) _resizeObserver.disconnect();
        _resizeObserver = new ResizeObserver(() => {
            if (resizeTimer) clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
                if (_isReflowing) return;
                const pw = Math.floor(htmlPages.clientWidth / 2);
                const ph = htmlPages.clientHeight;
                // Only reflow if page dimensions actually changed
                if (pw === _lastRenderedWidth && ph === _lastRenderedHeight) return;
                _lastRenderedWidth = pw;
                _lastRenderedHeight = ph;
                // Lock fingerprint during resize so highlight shows
                if (!_lockedParaId) {
                    const leftPageHtml = _htmlPages[_currentPage] || '';
                    _lockedParaId = getFirstParagraphId(leftPageHtml);
                }
                lockParagraphId(_lockedParaId);
                refreshHtmlPagination();
            }, 150);
        });
        _resizeObserver.observe(htmlPages);

        // Track initial dimensions so the ResizeObserver doesn't fire on first paint
        _lastRenderedWidth = Math.floor(htmlPages.clientWidth / 2);
        _lastRenderedHeight = htmlPages.clientHeight;

        if (loadingEl) loadingEl.style.display = 'none';
        updatePageInfo();
        mountToolsPanel();
        console.log(`[aria-player] [perf] total load: ${(performance.now() - t0).toFixed(0)}ms`);
    } catch (e) {
        console.error('[BookReader] Failed to load HTML:', e);
        if (loadingEl) loadingEl.innerHTML = '<div style="color:var(--text-muted);">Failed to load book</div>';
    }
}

// ── Book HTML sanitization ──
// Book files (EPUB/HTML) are untrusted input rendered as innerHTML in the
// app's webview, which has window.bridge access. Strip everything that could
// execute code: script/object/embed/iframe/form elements, event-handler
// attributes, and script-capable URL schemes in href/src. Styling, images,
// links, and structure are preserved so normal books render unchanged.

const BOOK_STRIP_TAGS = new Set(['SCRIPT', 'IFRAME', 'OBJECT', 'EMBED', 'FORM', 'APPLET', 'FRAME', 'FRAMESET']);
const BOOK_STRIP_ATTRS = /^on[a-z]+$/i;

// Sanitize a book's body. Returns a count of *active-content* items removed
// (scripts/objects/iframes, event handlers, script-capable URLs, dangerous CSS)
// so the reader can show a notice. Count 0 = nothing suspicious was stripped.
export function sanitizeBookBody(body: Element | null): number {
    if (!body) return 0;
    let removed = 0;
    // Remove active-content elements (walk from the end so removal doesn't
    // invalidate the live NodeList).
    const all = Array.from(body.querySelectorAll('*'));
    for (let i = all.length - 1; i >= 0; i--) {
        const el = all[i];
        if (BOOK_STRIP_TAGS.has(el.tagName)) {
            el.remove();
            removed++;
            continue;
        }
        // <style> survives as structure but its rules must not be able to
        // beacon/exfil via external url()/@import — sanitize the rules.
        if (el.tagName === 'STYLE') {
            const res = sanitizeBookCss(el.textContent || '');
            if (res.active) removed++;
            el.textContent = res.css;
            continue;
        }
        // Neutralize event handlers and script-capable URLs.
        for (const attr of Array.from(el.attributes)) {
            const name = attr.name;
            if (BOOK_STRIP_ATTRS.test(name)) {
                el.removeAttribute(name);
                removed++;
                continue;
            }
            const val = (attr.value || '').trim().toLowerCase();
            if ((name === 'href' || name === 'src') &&
                (val.startsWith('javascript:') || val.startsWith('vbscript:') ||
                 val.startsWith('data:text/html') || val.startsWith('data:text/javascript'))) {
                el.removeAttribute(name);
                removed++;
            }
        }
    }
    return removed;
}

// ── Book CSS sanitization ──
// Book stylesheets are untrusted and are inlined into a <style> element, so
// they can't run JS but CAN fire external requests and exfiltrate data via
// url()/@import. Strip those while keeping legitimate relative url() (fonts,
// images) which the reader rewrites to /local paths.

const BOOK_CSS_URL_BAD = /^(?:https?:)?\/\//i;                 // http://, https://, //host
const BOOK_CSS_URL_DATA = /^data:/i;                           // data: URIs
const BOOK_CSS_BAD_KEYWORDS = /@import|expression\s*\(|behavior\s*:|@font-face/i;

// Remove every occurrence of a balanced call `name(...)` (nested parens OK).
function stripBalancedCalls(text: string, startRe: RegExp): string {
    let out = text;
    let m: RegExpExecArray | null;
    startRe.lastIndex = 0;
    while ((m = startRe.exec(out)) !== null) {
        const start = m.index;
        let depth = 1;
        let i = start + m[0].length;
        while (i < out.length && depth > 0) {
            if (out[i] === '(') depth++;
            else if (out[i] === ')') depth--;
            i++;
        }
        out = out.slice(0, start) + out.slice(i);
        startRe.lastIndex = start; // re-scan from the same position
    }
    return out;
}

// Sanitize book CSS. Returns the cleaned CSS plus whether any *active-content*
// construct (@import, expression(), behavior:) was removed. Remote url()
// (fonts/images) is neutralized silently — it's common in legit books and
// shouldn't trigger a user notice.
export function sanitizeBookCss(css: string): { css: string; active: boolean } {
    if (!css) return { css: '', active: false };
    let active = false;
    // Drop whole @import rules (their urls are external fetches).
    let out = css.replace(/@import[^;]*;/gi, () => { active = true; return ''; });
    // Drop @font-face blocks (external font loads are network beacons).
    out = out.replace(/@font-face\s*\{[^}]*\}/gi, '');
    // Remove url(...) values that point off-box (absolute/http/data schemes).
    out = out.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, _q, raw) => {
        const v = (raw || '').trim();
        if (BOOK_CSS_URL_BAD.test(v) || BOOK_CSS_URL_DATA.test(v)) return 'none';
        return m;
    });
    // Drop legacy expression(...) constructs entirely (IE-only). Handles
    // nested parens by depth counting so no residue remains.
    const beforeExpr = out;
    out = stripBalancedCalls(out, /expression\s*\(/i);
    if (out !== beforeExpr) active = true;
    // Strip any remaining dangerous tokens defensively.
    const beforeTok = out;
    out = out.replace(BOOK_CSS_BAD_KEYWORDS, '');
    if (out !== beforeTok) active = true;
    return { css: out, active };
}

// Show a small, non-blocking, once-per-book warning when active content was
// stripped from a book for safety. Dismissed permanently per book. Remote
// fonts/images (normal in legit books) never trigger this.
function showBookCleanedNotice(removedActive: number): void {
    if (removedActive <= 0) return;
    const bookId = _currentBookId;
    if (!bookId) return;
    const flagKey = `book_cleaned_notice_${bookId}`;
    if (config.get(flagKey, false)) return;
    config.set(flagKey, true);
    config.save();

    const notice = document.createElement('div');
    notice.style.cssText =
        'position:absolute; top:10px; left:50%; transform:translateX(-50%); z-index:20; max-width:560px; ' +
        'display:flex; align-items:flex-start; gap:10px; ' +
        'background:#2d1111; border:1px solid #e74c3c; border-radius:8px; padding:10px 14px; ' +
        'font-size:calc(12px + var(--font-offset)); color:var(--text-main); box-shadow:0 4px 16px rgba(0,0,0,0.5);';
    const icon = document.createElement('i');
    icon.className = 'fas fa-triangle-exclamation';
    icon.style.cssText = 'color:#e74c3c; margin-top:2px;';
    const text = document.createElement('span');
    text.style.cssText = 'flex:1; line-height:1.5;';
    text.textContent = 'This book contained scripts or embedded content that Aria removed for safety. This could have been used maliciously — please make sure the book is from a trusted source.';
    const close = document.createElement('button');
    close.textContent = '✕';
    close.style.cssText = 'background:none; border:none; color:var(--text-muted); cursor:pointer; font-size:13px; padding:0 2px; flex-shrink:0;';
    close.setAttribute('aria-label', 'Dismiss');
    close.addEventListener('click', () => notice.remove());
    notice.appendChild(icon);
    notice.appendChild(text);
    notice.appendChild(close);
    const content = document.getElementById('reader-content');
    if (content) {
        content.appendChild(notice);
        // Keep it visible long enough to read; dismissible sooner.
        setTimeout(() => notice.remove(), 15000);
    }
}

function splitHtmlIntoChapters(html: string, bodyChildren?: HTMLCollection): string[] {
    // Split by chapter headings or page breaks
    const chapterPattern = /<h[12][^>]*>.*?<\/h[12]>|<hr\s*\/?>/gi;
    const parts = html.split(chapterPattern);

    if (parts.length <= 1) {
        // No clear chapters - split by DOM element boundaries, not character slice.
        // Walking body.children and bucketing block elements by outerHTML length
        // avoids slicing through tags/entities (a correctness bug in the old approach).
        const SYNT_HETIC_CAP = 4000;
        const result: string[] = [];
        if (bodyChildren) {
            let current = '';
            for (const child of Array.from(bodyChildren)) {
                const outer = (child as Element).outerHTML;
                if (current.length + outer.length > SYNT_HETIC_CAP && current) {
                    result.push(current);
                    current = outer;
                } else {
                    current += outer;
                }
            }
            if (current) result.push(current);
        }

        if (result.length > 1) return result;
        // Fallback: character-slice only if DOM walking produced nothing
        const pageSize = 3000;
        const fallback: string[] = [];
        for (let i = 0; i < html.length; i += pageSize) {
            fallback.push(html.slice(i, i + pageSize));
        }
        return fallback;
    }

    // Include the headings in the output
    const result: string[] = [];
    let current = '';
    const segments = html.split(/(<h[12][^>]*>.*?<\/h[12]>|<hr\s*\/?>)/gi);
    for (const seg of segments) {
        if (seg.match(/^<h[12]/i) || seg.match(/^<hr/i)) {
            if (current) result.push(current);
            current = seg;
        } else {
            current += seg;
        }
    }
    if (current) result.push(current);

    return result.filter(ch => ch.trim().length > 0);
}

// ── Atom flattening ────────────────────────────────────────────────────
//
// Before pagination, every chapter is flattened into a list of block-level
// "atoms". This avoids the wrapper-div problem: Calibre often wraps groups
// of paragraphs or images in a container <div>; top-level childNodes would
// treat that container as one un-splittable blob, causing 2-page covers
// and image-heavy sections to overflow. Flattening extracts each <p>, <h>,
// <figure>, <blockquote>, standalone <img>, and leaf <div> as an individual
// atom, discarding purely structural wrapper divs.

interface PageAtom {
    html: string;
    hasImage: boolean;
}

const BLOCK_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'FIGURE', 'BLOCKQUOTE', 'LI', 'PRE', 'HR', 'TABLE']);

function _hasBlockChild(node: Element): boolean {
    for (const child of Array.from(node.children)) {
        if (BLOCK_TAGS.has(child.tagName) || _hasBlockChild(child)) return true;
    }
    return false;
}

function _collectAtoms(node: Element, atoms: PageAtom[], parserHost: HTMLElement): void {
    const tag = node.tagName;
    if (BLOCK_TAGS.has(tag)) {
        parserHost.innerHTML = '';
        parserHost.appendChild(node.cloneNode(true));
        atoms.push({ html: parserHost.innerHTML, hasImage: node.querySelector('img') !== null });
        return;
    }
    if (tag === 'DIV') {
        if (_hasBlockChild(node)) {
            // Wrapper div - recurse into children, discard the wrapper
            for (const child of Array.from(node.children)) {
                _collectAtoms(child, atoms, parserHost);
            }
        } else {
            // Leaf div (inline content only) - keep as one atom
            parserHost.innerHTML = '';
            parserHost.appendChild(node.cloneNode(true));
            atoms.push({ html: parserHost.innerHTML, hasImage: node.querySelector('img') !== null });
        }
        return;
    }
    if (tag === 'IMG' || tag === 'SVG') {
        parserHost.innerHTML = '';
        parserHost.appendChild(node.cloneNode(true));
        atoms.push({ html: parserHost.innerHTML, hasImage: true });
        return;
    }
    // Unknown element - check for block children
    if (_hasBlockChild(node)) {
        for (const child of Array.from(node.children)) {
            _collectAtoms(child, atoms, parserHost);
        }
    } else {
        parserHost.innerHTML = '';
        parserHost.appendChild(node.cloneNode(true));
        atoms.push({ html: parserHost.innerHTML, hasImage: node.querySelector('img') !== null });
    }
}

function flattenToAtoms(chapterHtml: string): PageAtom[] {
    const host = document.createElement('div');
    host.innerHTML = chapterHtml;
    const atoms: PageAtom[] = [];
    const parserHost = document.createElement('div');
    for (const child of Array.from(host.children)) {
        _collectAtoms(child, atoms, parserHost);
    }
    // If no atoms were extracted (plain-text chapter), wrap as single atom
    if (atoms.length === 0 && host.textContent?.trim()) {
        atoms.push({ html: `<p>${host.textContent.trim()}</p>`, hasImage: false });
    }
    return atoms;
}

/**
 * Split chapter content into pages that fit the viewport (sync, deprecated - use async version).
 */
function splitContentIntoPages(chapters: string[], pageWidth: number, pageHeight: number): string[] {
    const pages: string[] = [];
    const probe = document.createElement('div');
    probe.className = 'book-css-scope';
    probe.innerHTML = `<style>${scopedBookCss()}\n${pageBoxCss(pageHeight)}</style><div class="book-page-content" id="temp-measure"></div>`;
    probe.style.cssText = `position:absolute; left:-9999px; top:0; width:${pageWidth}px; font-size:${_fontSizePx}px; font-family:${buildBookFontStack(_fontFamily)};`;
    document.body.appendChild(probe);
    const measureEl = probe.querySelector('#temp-measure') as HTMLElement;

    let currentPage = '';
    for (const chapterHtml of chapters) {
        const atoms = flattenToAtoms(chapterHtml);
        for (const atom of atoms) {
            measureEl.innerHTML = currentPage + atom.html;
            if (measureEl.scrollHeight > pageHeight && currentPage) {
                pages.push(currentPage);
                currentPage = atom.html;
            } else {
                currentPage += atom.html;
            }
        }
    }
    if (currentPage) pages.push(currentPage);

    document.body.removeChild(probe);
    return pages;
}

/**
 * Async version using requestAnimationFrame - processes ~10 chapters per
 * frame so the browser gets to repaint between batches. Shows progress.
 */

/** Wait for all img elements in a container to finish loading (or fail). */
async function _waitForImages(container: HTMLElement): Promise<void> {
    const imgs = Array.from(container.querySelectorAll('img')) as HTMLImageElement[];
    if (imgs.length === 0) return;
    await Promise.all(imgs.map(img => {
        if (img.complete) return Promise.resolve();
        return new Promise<void>(resolve => {
            const done = () => { img.removeEventListener('load', done); img.removeEventListener('error', done); resolve(); };
            img.addEventListener('load', done);
            img.addEventListener('error', done);
        });
    }));
}

const ATOM_YIELD_INTERVAL = 50;

async function splitContentIntoPagesAsync(
    chapters: string[], pageWidth: number, pageHeight: number,
    progressEl: HTMLElement | null
): Promise<string[]> {
    const pages: string[] = [];
    let tFlatten = 0, tImages = 0, tMeasure = 0;

    const probe = document.createElement('div');
    probe.className = 'book-css-scope';
    probe.innerHTML = `<style>${scopedBookCss()}\n${pageBoxCss(pageHeight)}</style><div class="book-page-content" id="temp-measure"></div>`;
    probe.style.cssText = `position:absolute; left:-9999px; top:0; width:${pageWidth}px; font-size:${_fontSizePx}px; font-family:${buildBookFontStack(_fontFamily)};`;
    document.body.appendChild(probe);
    const measureEl = probe.querySelector('#temp-measure') as HTMLElement;

    let atomIndex = 0;

    for (let ci = 0; ci < chapters.length; ci++) {
        let ta = performance.now();
        const atoms = flattenToAtoms(chapters[ci]);
        tFlatten += performance.now() - ta;
        let currentPage = '';

        for (const atom of atoms) {
            ta = performance.now();
            measureEl.innerHTML = currentPage + atom.html;
            if (atom.hasImage) {
                const tw = performance.now();
                await _waitForImages(measureEl);
                tImages += performance.now() - tw;
            }
            tMeasure += performance.now() - ta;
            const height = measureEl.scrollHeight;

            if (height > pageHeight && currentPage) {
                pages.push(currentPage);
                currentPage = atom.html;
            } else {
                currentPage += atom.html;
            }

            atomIndex++;
            if (atomIndex % ATOM_YIELD_INTERVAL === 0) {
                if (progressEl && chapters.length > 0) {
                    const pct = Math.round((ci / chapters.length) * 100);
                    progressEl.innerHTML = `<div style="font-size:14px; color:var(--text-muted);">Loading Book… ${pct}%</div>`;
                }
                await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
            }
        }
        if (currentPage) pages.push(currentPage);
    }

    document.body.removeChild(probe);
    console.log(`[aria-player] [perf] paginate detail: flatten=${tFlatten.toFixed(0)}ms images=${tImages.toFixed(0)}ms measure=${tMeasure.toFixed(0)}ms`);
    return pages;
}

/**
 * Paginate a single chapter's atoms into a list of page HTML strings.
 * Uses the measurement div (same logic as splitContentIntoPagesAsync).
 */
async function paginateChapter(
    chapterIdx: number,
    pageWidth: number,
    pageHeight: number
): Promise<string[]> {
    const atoms = _atomCache[chapterIdx];
    if (!atoms || atoms.length === 0) return [];

    // Build a single probe containing ALL atoms as siblings.
    // One innerHTML write → one browser layout pass.
    // Use opacity:0 instead of position:absolute so Qt WebEngine
    // still computes image layout (position:absolute off-screen
    // causes images to load but not get rendered dimensions).
    const probe = document.createElement('div');
    probe.className = 'book-css-scope';
    probe.innerHTML = `<style>${scopedBookCss()}\n${pageBoxCss(pageHeight)}</style><div class="book-page-content" id="tm" style="position:relative; padding:${PAGE_PADDING}px;"></div>`;
    probe.style.cssText = `position:fixed; top:0; left:0; width:${pageWidth}px; opacity:0; pointer-events:none; font-size:${_fontSizePx}px; font-family:${buildBookFontStack(_fontFamily)};`;
    document.body.appendChild(probe);
    const container = probe.querySelector('#tm')!;
    container.innerHTML = atoms.map(a => a.html).join('\n');

    // Wait for images to load before reading layout
    await _waitForImages(container);

    // Walk children and find page breaks by offsetTop.
    // offsetTop is relative to the positioned container, so it accounts
    // for padding-top naturally - children start at padding-top offset.
    const children = Array.from(container.children) as HTMLElement[];
    const pageBreakIndices: number[] = [0]; // atom index where each page starts
    let pageStartTop = PAGE_PADDING; // first child starts after padding-top

    for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const childBottom = child.offsetTop + child.offsetHeight;

        if (childBottom > pageStartTop + pageHeight) {
            // This atom overflows the current page - start a new page
            pageBreakIndices.push(i);
            pageStartTop = child.offsetTop;
        }
    }

    document.body.removeChild(probe);

    // Convert atom-index ranges to page HTML strings
    const pages: string[] = [];
    for (let p = 0; p < pageBreakIndices.length; p++) {
        const start = pageBreakIndices[p];
        const end = p + 1 < pageBreakIndices.length ? pageBreakIndices[p + 1] : atoms.length;
        pages.push(atoms.slice(start, end).map(a => a.html).join('\n'));
    }
    return pages;
}

/**
 * Ensure a chapter's pages are paginated. Appends to _htmlPages in order.
 */
async function ensureChapter(
    idx: number,
    w: number,
    h: number
): Promise<string[]> {
    if (_chapterPages[idx]) return _chapterPages[idx]!;
    const pages = await paginateChapter(idx, w, h);
    _chapterPages[idx] = pages;
    _htmlPages.push(...pages);
    return pages;
}

/**
 * Render a single HTML page into a div element.
 */
function renderHtmlPage(div: HTMLElement, html: string): void {
    div.innerHTML = `
        <div class="book-page-content" style="font-size:${_fontSizePx}px; color:${_fontColor || 'var(--text-main)'}; font-family:${buildBookFontStack(_fontFamily)}; height:100%; overflow:hidden;">
            ${html}
        </div>
    `;
    div.style.backgroundColor = _bgColor || 'var(--bg-dark)';
}

/**
 * Render HTML pages into the 4-div structure for PageTurn animation.
 * Called by PageTurn.nextPage() and PageTurn.prevPage().
 */
async function renderHtmlPageTurn(
    leftPage: number,
    rightPage: number,
    leftDiv: HTMLElement,
    rightDiv: HTMLElement
): Promise<void> {
    if (!_htmlPages) return;

    if (leftPage >= 0 && leftPage < _htmlPages.length) {
        renderHtmlPage(leftDiv, _htmlPages[leftPage]);
        leftDiv.style.display = '';
    } else {
        leftDiv.style.display = 'none';
    }

    if (rightPage >= 0 && rightPage < _htmlPages.length) {
        renderHtmlPage(rightDiv, _htmlPages[rightPage]);
        rightDiv.style.display = '';
    } else {
        rightDiv.style.display = 'none';
    }
}

let _conversionPollTimer: ReturnType<typeof setInterval> | null = null;

function loadTextFallback(filePath: string): Promise<void> {
    const loadingEl = document.getElementById('reader-loading');
    if (loadingEl) loadingEl.innerHTML = '<div style="font-size:14px; color:var(--text-muted);">Loading Book…</div>';

    // Poll for conversion completion
    if (_conversionPollTimer) clearInterval(_conversionPollTimer);
    _conversionPollTimer = setInterval(async () => {
        if (!_currentBookId) { clearInterval(_conversionPollTimer!); return; }
        const html = await bridge.getBookEpubPath(_currentBookId, _currentFileIndex);
        if (html && _currentBookId) {
            clearInterval(_conversionPollTimer!);
            _conversionPollTimer = null;
            await loadHtml(html);
        }
    }, 2000);

    return Promise.resolve();
}

function showNoBookFile(): void {
    const loadingEl = document.getElementById('reader-loading');
    if (loadingEl) {
        loadingEl.innerHTML = `
            <i class="fas fa-book-open" style="font-size:48px; opacity:0.3; margin-bottom:16px;"></i>
            <div style="font-size:14px; color:var(--text-muted); margin-bottom:16px;">No book file found</div>
            <div style="font-size:13px; color:var(--text-muted); max-width:400px; line-height:1.5;">
                Upload a PDF or EPUB to the book's folder for the reading experience.
            </div>
        `;
    }
}

function setupBookSync(): void {
    // The static demo uses separate short chapter files, so page/audio sync
    // would be misleading. Let the demo read and listen independently.
    if ((window as any).__ARIA_DEMO_AUDIO__) return;
    if (!_book || !_book.chapters) return;
    const boundaries: PageBoundary[] = [];
    for (let i = 0; i < _book.chapters.length; i++) {
        const ch = _book.chapters[i];
        const pageStart = Math.floor((i / _book.chapters.length) * _totalPages);
        boundaries.push({
            page: pageStart,
            start_ms: ch.start_ms || 0,
            end_ms: (ch.start_ms || 0) + (ch.duration_ms || 0),
            chapter_id: ch.id,
            chapter_title: ch.title,
        });
    }
    _bookSync = new BookSync();
    _bookSync.setBoundaries(boundaries);
    _bookSync.setPageChangeCallback((page) => {
        _currentPage = page;
        updatePageInfo();
    });
    _bookSync.start();
}

function updatePageInfo(): void {
    const infoEl = document.getElementById('reader-page-info');
    if (infoEl) {
        infoEl.textContent = `Page ${_currentPage + 1} / ${_totalPages}`;
    }
    const slider = document.getElementById('reader-page-slider') as HTMLInputElement;
    if (slider && _totalPages > 0) {
        slider.max = String(_totalPages - 1);
        slider.value = String(_currentPage);
    }
}

/**
 * Extract a fingerprint from the first paragraph of an HTML page string.
 * Used to track reading position across reflows.
 */
function getFirstParagraphId(html: string): string {
    const div = document.createElement('div');
    div.innerHTML = html;
    // Primary: use data-aria-para attribute (unique numeric ID)
    const firstLabeled = div.querySelector('[data-aria-para]');
    if (firstLabeled) {
        return firstLabeled.getAttribute('data-aria-para') || '';
    }
    // Fallback: text fingerprint for pages without IDs (backward compat)
    const paragraphs = div.querySelectorAll('p');
    for (const p of paragraphs) {
        const text = (p.textContent || '').replace(/\s+/g, ' ').trim();
        if (text.length >= 20) return `text:${text.slice(0, 120)}`;
    }
    const raw = div.textContent || '';
    const fallback = raw.replace(/\s+/g, ' ').trim().slice(0, 120);
    return fallback ? `text:${fallback}` : '';
}

/**
 * Search all pages for the one containing the given ID.
 * Supports both numeric paragraph IDs and text fingerprints (backward compat).
 */
function findPageById(pages: string[], id: string): number {
    if (!id) return -1;

    // Numeric paragraph ID - attribute search (fast)
    if (/^\d+$/.test(id)) {
        const attr = `data-aria-para="${id}"`;
        for (let i = 0; i < pages.length; i++) {
            if (pages[i].includes(attr)) {
                return i;
            }
        }
        // Nested ID fallback
        for (let i = 0; i < pages.length; i++) {
            const div = document.createElement('div');
            div.innerHTML = pages[i];
            if (div.querySelector(`[data-aria-para="${id}"]`)) {
                return i;
            }
        }
        return -1;
    }

    // Text fingerprint fallback
    if (id.startsWith('text:')) {
        const text = id.slice(5).replace(/\s+/g, ' ');
        for (let i = 0; i < pages.length; i++) {
            const div = document.createElement('div');
            div.innerHTML = pages[i];
            const paragraphs = div.querySelectorAll('p');
            for (const p of paragraphs) {
                const pText = (p.textContent || '').replace(/\s+/g, ' ').trim();
                if (pText.length >= 20 && pText.startsWith(text)) {
                    return i;
                }
            }
        }
    }

    return -1;
}

/**
 * Find which page contains an element with the given HTML id attribute.
 * Used for internal book links (e.g. <a href="#aria_link-5">).
 */
function findPageByElementId(pages: string[], elementId: string): number {
    if (!elementId || !_htmlPages) return -1;
    const escaped = elementId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const attrPattern = `id="${escaped}"`;
    for (let i = 0; i < pages.length; i++) {
        if (pages[i].includes(attrPattern)) return i;
    }
    // Nested fallback
    for (let i = 0; i < pages.length; i++) {
        const div = document.createElement('div');
        div.innerHTML = pages[i];
        if (div.querySelector(`#${CSS.escape(elementId)}`)) return i;
    }
    return -1;
}

/**
 * Lock the paragraph ID. Highlight is applied after reflow completes.
 * Lock is permanent (cleared on page turn).
 */
function lockParagraphId(fp: string): void {
    _lockedParaId = fp;
}

/**
 * Show highlight on the tracked paragraph, then fade after 2s.
 * Called after reflow completes so the timer starts from the right moment.
 */
function showHighlightThenFade(): void {
    if (!_lockedParaId) return;
    highlightTrackedParagraph(_lockedParaId);
    if (_highlightTimer) clearTimeout(_highlightTimer);
    _highlightTimer = setTimeout(() => {
        clearHighlight();
        _highlightTimer = null;
    }, 2000);
}

/**
 * Highlight the tracked paragraph on the current left page.
 */
function highlightTrackedParagraph(fp: string): void {
    clearHighlight();
    if (!fp) return;
    for (const id of ['html-left-current', 'html-right-current']) {
        const page = document.getElementById(id);
        if (!page) continue;
        const content = page.querySelector('.book-page-content');
        if (!content) continue;

        // Try numeric paragraph ID first
        if (/^\d+$/.test(fp)) {
            const el = content.querySelector(`[data-aria-para="${fp}"]`);
            if (el) {
                // Navigate up to the nearest block element (p, h2, etc.)
                // so the CSS padding covers the full width, not just an inline span.
                const block = (el as HTMLElement).closest('p, h1, h2, h3, h4, h5, h6, li, td, th, blockquote');
                const target = block || (el as HTMLElement);
                target.classList.add('book-track-highlight');
                _highlightEl = target;
                return;
            }
        }

        // Fallback: text fingerprint
        if (fp.startsWith('text:')) {
            const text = fp.slice(5).replace(/\s+/g, ' ');
            const paragraphs = content.querySelectorAll('p');
            for (const p of paragraphs) {
                const pText = (p.textContent || '').replace(/\s+/g, ' ').trim();
                if (pText.length >= 20 && pText.startsWith(text)) {
                    (p as HTMLElement).classList.add('book-track-highlight');
                    _highlightEl = p as HTMLElement;
                    return;
                }
            }
        }
    }
}

function clearHighlight(): void {
    if (_highlightEl) {
        _highlightEl.classList.remove('book-track-highlight');
        _highlightEl = null;
    }
}

/**
 * Show a zoomed view of an image in a full-screen overlay.
 */
function showImageZoom(img: HTMLImageElement): void {
    const overlay = document.createElement('div');
    overlay.className = 'reader-image-overlay';
    const zoomed = document.createElement('img');
    zoomed.src = img.src;
    zoomed.alt = img.alt || '';
    overlay.appendChild(zoomed);
    document.body.appendChild(overlay);
    overlay.addEventListener('click', () => overlay.remove());
}

// ── Position Slot Helpers ─────────────────────────────────────────────

// ── Reader queue hover reveal (mimics fullscreen edge-zone behavior)

const READER_EDGE_PX = 30;
const READER_LATCH_PX = 350; // now-playing width + buffer
let _readerRightLockedUntil = 0;

function _onReaderMouseMove(e: MouseEvent): void {
    const np = document.querySelector<HTMLElement>('.now-playing-panel');
    if (!np || !np.classList.contains('reader-queue-collapsed')) return;

    const { clientX, clientY } = e;
    const w = window.innerWidth;
    const now = Date.now();
    const isActive = np.classList.contains('active-panel');

    // Deadzone: top 100px doesn't trigger the panel
    if (clientY < 100) return;

    const atEdge = clientX > w - READER_EDGE_PX;
    if (atEdge) _readerRightLockedUntil = now + 350;

    const shouldShow = atEdge
        || now < _readerRightLockedUntil
        || (isActive && clientX > w - READER_LATCH_PX);

    np.classList.toggle('active-panel', shouldShow);
}

interface PositionSlot { fp: string; time: number; }

function _positionGroup(): Record<string, PositionSlot> {
    const key = String(_currentFileIndex);
    if (!_readerState.positions[key] || typeof _readerState.positions[key] !== "object") {
        _readerState.positions[key] = {};
    }
    return _readerState.positions[key];
}

function readSlot(slot: string): PositionSlot {
    const val = _positionGroup()[slot] as any;
    if (val && typeof val === 'object' && val.fp && val.time) return val;
    return { fp: '', time: 0 };
}

function writeSlot(slot: string, fp: string): void {
    _positionGroup()[slot] = { fp, time: Date.now() };
    scheduleReaderStateSave();
}

// ── Bookmark Mode ────────────────────────────────────────────────────


// ── Bookmark Panel ────────────────────────────────────────────────────

function toggleBookmarkPanel(): void {
    if (!_currentBookId) return;
    if (_bookmarkPanelOpen) {
        closeBookmarkPanel();
    } else {
        openBookmarkPanel();
    }
}

function openBookmarkPanel(): void {
    if (_bookmarkPanelOpen || !_currentBookId) return;
    _bookmarkPanelOpen = true;

    // Hide lyrics panel if visible
    if (isLyricsVisible()) setLyricsVisible(false);

    // Highlight the bookmark button
    const btn = document.getElementById('reader-bookmark');
    if (btn) btn.style.color = 'var(--accent)';

    // Slide in the now-playing panel (it may be collapsed off-screen)
    const np = document.querySelector<HTMLElement>('.now-playing-panel');
    if (np) np.classList.add('active-panel');

    // Ensure the bookmark panel element exists
    ensureBookmarkPanel();

    // Show the bookmark panel with slide animation
    const panel = document.getElementById('reader-bookmark-panel');
    if (panel) {
        panel.style.display = 'flex';
        panel.style.opacity = '1';
        requestAnimationFrame(() => {
            panel.classList.add('active-panel');
        });
    }

    // Load bookmarks from database
    loadBookmarksFromDb();
}

function closeBookmarkPanel(): void {
    if (!_bookmarkPanelOpen) return;
    _bookmarkPanelOpen = false;

    // Unhighlight the bookmark button
    const btn = document.getElementById('reader-bookmark');
    if (btn) btn.style.color = 'var(--text-muted)';

    // Hide the bookmark panel
    const panel = document.getElementById('reader-bookmark-panel');
    if (panel) {
        panel.classList.remove('active-panel');
        panel.style.opacity = '0';
        setTimeout(() => { panel.style.display = 'none'; }, 300);
    }

    // Slide out the now-playing panel
    const np = document.querySelector<HTMLElement>('.now-playing-panel');
    if (np) np.classList.remove('active-panel');
}

function removeBookmarkPanel(): void {
    closeBookmarkPanel();
    _bookmarkPanelEl = null;
    _selectedBookmarkId = null;
}

function ensureBookmarkPanel(): void {
    if (_bookmarkPanelEl) return;

    // Find the existing panel in the HTML (not dynamically created)
    const panel = document.getElementById('reader-bookmark-panel');
    if (!panel) return;
    _bookmarkPanelEl = panel;

    // Wire buttons
    document.getElementById('bm-place')?.addEventListener('click', () => {
        enterBookmarkPlacementMode();
    });
    document.getElementById('bm-close')?.addEventListener('click', () => {
        closeBookmarkPanel();
    });
    document.getElementById('bm-notes')?.addEventListener('blur', () => saveBookmarkNotes());
}

async function loadBookmarksFromDb(): Promise<void> {
    if (!_currentBookId) return;
    let bookmarks = await bridge.getBookmarks(_currentBookId, _currentFileIndex);

    bookmarks = bookmarks.filter((b: any) => !b.para_id.startsWith('pdf:'));

    renderBookmarkList(bookmarks);
}

function renderBookmarkList(bookmarks: any[]): void {
    const listEl = document.getElementById('bm-list');
    if (!listEl) return;

    if (bookmarks.length === 0) {
        listEl.innerHTML = '<div style="text-align:center; padding:20px; color:var(--text-muted); font-size:calc(13px + var(--font-offset));">No bookmarks yet</div>';
        return;
    }

    listEl.innerHTML = '';
    bookmarks.forEach((bm) => {
        const item = document.createElement('div');
        item.className = 'bm-item';
        item.style.cssText = 'display:flex; align-items:center; gap:8px; padding:8px 12px; cursor:pointer; border-bottom:1px solid var(--border); transition:background 0.15s;';
        if (bm.id === _selectedBookmarkId) {
            item.style.background = 'var(--bg-panel-hover)';
        }

        // Drag handle
        const handle = document.createElement('i');
        handle.className = 'fas fa-grip-vertical';
        handle.style.cssText = 'color:var(--text-muted); cursor:grab; flex-shrink:0;';

        // Preview text - show name if set, otherwise para_id (format PDF bookmarks nicely)
        const preview = document.createElement('span');
        preview.style.cssText = 'flex:1; font-size:calc(13px + var(--font-offset)); color:var(--text-main); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;';
        let displayText = bm.name || bm.para_id;
        if (!bm.name && bm.para_id.startsWith('pdf:page=')) {
            displayText = `Page ${parseInt(bm.para_id.replace('pdf:page=', ''), 10) + 1}`;
        }
        preview.textContent = displayText;

        // Trash button (single click shows "Delete?", second click confirms)
        const trash = document.createElement('button');
        trash.className = 'lmp-remove';
        trash.style.cssText = 'opacity:0.5; font-size:calc(12px + var(--font-offset)); white-space:nowrap;';
        trash.innerHTML = '<i class="fas fa-trash"></i>';
        let trashTimer: ReturnType<typeof setTimeout> | null = null;
        trash.addEventListener('click', (e) => {
            e.stopPropagation();
            if (trash.classList.contains('lmp-clear-confirming')) {
                if (trashTimer) { clearTimeout(trashTimer); trashTimer = null; }
                deleteBookmarkFromDb(bm.id);
            } else {
                trash.classList.add('lmp-clear-confirming');
                trash.textContent = 'Delete?';
                trashTimer = setTimeout(() => {
                    trash.classList.remove('lmp-clear-confirming');
                    trash.innerHTML = '<i class="fas fa-trash"></i>';
                    trashTimer = null;
                }, 5000);
            }
        });

        item.appendChild(handle);
        item.appendChild(preview);
        item.appendChild(trash);

        // Single-click: select and show notes
        item.addEventListener('click', (e) => {
            if ((e.target as HTMLElement).closest('.lmp-remove')) return;
            selectBookmark(bm);
        });

        // Double-click: navigate to bookmark
        item.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            navigateToBookmark(bm);
        });

        listEl.appendChild(item);
    });
}

function selectBookmark(bm: any): void {
    _selectedBookmarkId = bm.id;

    // Highlight selected in list
    const listEl = document.getElementById('bm-list');
    if (listEl) {
        listEl.querySelectorAll('.bm-item').forEach((item) => {
            (item as HTMLElement).style.background = '';
        });
        const items = listEl.querySelectorAll('.bm-item');
        const idx = Array.from(items).findIndex((item) => {
            const preview = (item as HTMLElement).querySelector('span');
            return preview?.textContent === (bm.name || bm.para_id);
        });
        if (idx >= 0 && items[idx]) {
            (items[idx] as HTMLElement).style.background = 'var(--bg-panel-hover)';
        }
    }

    // Show editor
    const editor = document.getElementById('bm-editor');
    if (editor) editor.style.display = 'block';

    // Populate name and notes
    const nameInput = document.getElementById('bm-name') as HTMLInputElement;
    const notesInput = document.getElementById('bm-notes') as HTMLTextAreaElement;
    if (nameInput) nameInput.value = bm.name || '';
    if (notesInput) notesInput.value = bm.notes || '';
}

let _bookmarkPlacementMode = false;

function enterBookmarkPlacementMode(): void {
    if (_bookmarkPlacementMode || !_currentBookId) return;
    _bookmarkPlacementMode = true;

    // Change cursor on the reader content area
    const content = document.getElementById('reader-content');
    if (content) content.classList.add('reader-bookmark-mode');

    // Wire paragraph hover + click on the rendered pages
    // Use #reader-content so both HTML and PDF books can receive clicks
    const readerContent = document.getElementById('reader-content');
    if (readerContent) {
        readerContent.addEventListener('mouseover', _onBookmarkHover);
        readerContent.addEventListener('mouseout', _onBookmarkOut);
        readerContent.addEventListener('click', _onBookmarkPlacementClick, { capture: true });
    }

    // Cancel on Escape
    document.addEventListener('keydown', _onBookmarkPlacementEscape);

    // Cancel on right-click
    readerContent.addEventListener('contextmenu', _onBookmarkPlacementContextMenu);

    // Update button text
    const placeBtn = document.getElementById('bm-place');
    if (placeBtn) placeBtn.innerHTML = '<i class="fas fa-bookmark"></i> Click a paragraph...';
}

function exitBookmarkPlacementMode(): void {
    if (!_bookmarkPlacementMode) return;
    _bookmarkPlacementMode = false;

    const content = document.getElementById('reader-content');
    if (content) content.classList.remove('reader-bookmark-mode');

    const readerContent = document.getElementById('reader-content');
    if (readerContent) {
        readerContent.removeEventListener('mouseover', _onBookmarkHover);
        readerContent.removeEventListener('mouseout', _onBookmarkOut);
        readerContent.removeEventListener('click', _onBookmarkPlacementClick, { capture: true });
    }

    // Clean up any lingering hover highlights
    document.querySelectorAll('.book-bookmark-hover').forEach(el => {
        el.classList.remove('book-bookmark-hover');
    });

    document.removeEventListener('keydown', _onBookmarkPlacementEscape);
    if (readerContent) {
        readerContent.removeEventListener('contextmenu', _onBookmarkPlacementContextMenu);
    }

    // Restore button text
    const placeBtn = document.getElementById('bm-place');
    if (placeBtn) placeBtn.innerHTML = '<i class="fas fa-bookmark"></i> Place Bookmark';
}

function _onBookmarkHover(e: Event): void {
    const target = (e.target as HTMLElement).closest('p, h1, h2, h3, h4, h5, h6, img');
    if (!target) return;
    // Remove previous hover highlights when moving between paragraphs
    document.querySelectorAll('.book-bookmark-hover').forEach(el => {
        el.classList.remove('book-bookmark-hover');
    });
    target.classList.add('book-bookmark-hover');
}

function _onBookmarkOut(e: Event): void {
    const related = (e.relatedTarget as HTMLElement)?.closest('p, h1, h2, h3, h4, h5, h6, img');
    if (related) return;
    // Remove hover from all elements
    document.querySelectorAll('.book-bookmark-hover').forEach(el => {
        el.classList.remove('book-bookmark-hover');
    });
}

/**
 * Generate an auto-name for a bookmark based on para_id.
 * HTML: "Para {N}" for numeric IDs, "Para {text...}" for fingerprints
 * PDF: "Page {N}"
 */
function _generateBookmarkName(paraId: string): string {
    if (paraId.startsWith('pdf:page=')) {
        return `Page ${parseInt(paraId.replace('pdf:page=', ''), 10) + 1}`;
    }
    if (/^\d+$/.test(paraId)) {
        return `Para ${paraId}`;
    }
    if (paraId.startsWith('text:')) {
        return `Para ${paraId.slice(5, 40)}...`;
    }
    return 'Bookmark';
}

/**
 * Generate a unique name by appending (1), (2), etc. if duplicates exist.
 */
function _uniqueBookmarkName(baseName: string, bookmarks: any[]): string {
    let name = baseName;
    let counter = 1;
    while (bookmarks.some((b: any) => b.name === name)) {
        name = `${baseName} (${counter})`;
        counter++;
    }
    return name;
}

async function _onBookmarkPlacementClick(e: Event): Promise<void> {
    if (!_bookmarkPlacementMode || !_currentBookId) return;
    const target = (e.target as HTMLElement);
    if (!target) return;
    e.stopPropagation();
    e.preventDefault();

    let paraId = '';

    // For HTML: extract paragraph ID from the clicked element
        let el: HTMLElement | null = target;
        while (el) {
            const id = el.getAttribute('data-aria-para');
            if (id) { paraId = id; break; }
            el = el.parentElement;
        }

        // Fallback to text fingerprint if no paragraph ID found
        if (!paraId) {
            const pText = (target.textContent || '').replace(/\s+/g, ' ').trim();
            if (pText.length < 10) return;
            paraId = `text:${pText.slice(0, 120)}`;
        }

    // Generate auto-name and prevent duplicates
    const baseName = _generateBookmarkName(paraId);
    const existingBookmarks = await bridge.getBookmarks(_currentBookId, _currentFileIndex);
    const bookmarkName = _uniqueBookmarkName(baseName, existingBookmarks);

    // Save to database
    const bookmarkId = await bridge.saveBookmark(_currentBookId, _currentFileIndex, paraId, bookmarkName, 0);

    exitBookmarkPlacementMode();

    if (bookmarkId > 0) {
        // Reload bookmarks
        await loadBookmarksFromDb();

        // Auto-select the new bookmark
        const bookmarks = await bridge.getBookmarks(_currentBookId, _currentFileIndex);
        const newBm = bookmarks.find((b: any) => b.id === bookmarkId);
        if (newBm) selectBookmark(newBm);

        showBookmarkToast();
    }
}

function _onBookmarkPlacementEscape(e: KeyboardEvent): void {
    if (e.key === 'Escape' && _bookmarkPlacementMode) {
        exitBookmarkPlacementMode();
    }
}

function _onBookmarkPlacementContextMenu(e: Event): void {
    e.preventDefault();
    exitBookmarkPlacementMode();
}

/**
 * Show context menu on right-click in reader content.
 * Offers "Place Bookmark" option at the right-click position.
 */
function _onReaderContextMenu(e: MouseEvent): void {
    if (!_currentBookId) return;
    // Only show context menu if not already in placement mode
    if (_bookmarkPlacementMode) return;

    const items = [
        {
            icon: 'fas fa-bookmark',
            label: 'Place Bookmark',
            action: () => {
                // Find nearest paragraph to the right-click coordinates
                const x = e.clientX;
                const y = e.clientY;
                _placeBookmarkAtPosition(x, y);
            },
        },
    ];

    showContextMenu(items, e.clientX, e.clientY);
}

/**
 * Place a bookmark at the given screen coordinates.
 * Finds the nearest paragraph element and places the bookmark there.
 */
async function _placeBookmarkAtPosition(x: number, y: number): Promise<void> {
    if (!_currentBookId) return;

    // Get element at click point
    const elementAtPoint = document.elementFromPoint(x, y);
    if (!elementAtPoint) return;

    let paraId = '';

    // For HTML: walk up from click target to find data-aria-para
    let el: HTMLElement | null = elementAtPoint;
    while (el) {
        const id = el.getAttribute('data-aria-para');
        if (id) { paraId = id; break; }
        el = el.parentElement;
        }

    // Fallback: find nearest paragraph by searching nearby elements
    if (!paraId) {
        const nearbyElements = document.elementsFromPoint(x, y);
        for (const elem of nearbyElements) {
            if (elem.tagName.match(/^P$/i) || elem.tagName.match(/^H[1-6]$/i)) {
                const id = elem.getAttribute('data-aria-para');
                if (id) { paraId = id; break; }
            }
        }

        // Last fallback: text fingerprint
        if (!paraId && elementAtPoint.textContent) {
            const pText = elementAtPoint.textContent.replace(/\s+/g, ' ').trim();
            if (pText.length >= 10) {
                paraId = `text:${pText.slice(0, 120)}`;
            }
        }
    }

    if (!paraId) return;

    // Generate auto-name and prevent duplicates
    const baseName = _generateBookmarkName(paraId);
    const existingBookmarks = await bridge.getBookmarks(_currentBookId, _currentFileIndex);
    const bookmarkName = _uniqueBookmarkName(baseName, existingBookmarks);

    // Save to database
    bridge.saveBookmark(_currentBookId, _currentFileIndex, paraId, bookmarkName, 0).then((bookmarkId: number) => {
        if (bookmarkId > 0) {
            loadBookmarksFromDb();
            showBookmarkToast();
        }
    });
}

async function navigateToBookmark(bm: any): Promise<void> {
    if (!_currentBookId || !_pageTurn) return;

    // HTML bookmark: find the page containing this paragraph
    const page = findPageById(_htmlPages, bm.para_id);
    if (page < 0) return;

    const goTo = page % 2 === 0 ? page : page - 1;
    await _pageTurn.goToPage(goTo, (lp, rp, lc, rc) => {
        renderHtmlPageTurn(lp, rp, lc, rc);
    });
    _currentPage = goTo;
    _lockedParaId = bm.para_id;
    updatePageInfo();
    showHighlightThenFade();
}

async function deleteBookmarkFromDb(bookmarkId: number): Promise<void> {
    await bridge.deleteBookmark(bookmarkId);
    if (_selectedBookmarkId === bookmarkId) {
        _selectedBookmarkId = null;
        const editor = document.getElementById('bm-editor');
        if (editor) editor.style.display = 'none';
    }
    await loadBookmarksFromDb();
}

async function saveBookmarkNotes(): Promise<void> {
    if (!_selectedBookmarkId) return;
    const nameInput = document.getElementById('bm-name') as HTMLInputElement;
    const notesInput = document.getElementById('bm-notes') as HTMLTextAreaElement;
    const name = nameInput?.value || '';
    const notes = notesInput?.value || '';
    await bridge.updateBookmarkNotes(_selectedBookmarkId, name, notes);
    // Refresh the list to show updated name
    await loadBookmarksFromDb();
    // Re-select the bookmark to keep it highlighted
    if (_selectedBookmarkId) {
        const bookmarks = await bridge.getBookmarks(_currentBookId!, _currentFileIndex);
        const bm = bookmarks.find((b: any) => b.id === _selectedBookmarkId);
        if (bm) selectBookmark(bm);
    }
}

function showBookmarkToast(): void {
    const toast = document.createElement('div');
    toast.className = 'reader-bookmark-toast';
    toast.innerHTML = '<i class="fas fa-bookmark"></i> Bookmark placed';
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('visible'));
    setTimeout(() => {
        toast.classList.remove('visible');
        setTimeout(() => toast.remove(), 300);
    }, 2000);
}

function showUnsavedNotesPrompt(): Promise<boolean> {
    return new Promise((resolve) => {
        const modal = document.createElement('div');
        modal.className = 'modal-overlay';
        modal.style.cssText = 'display:flex; align-items:center; justify-content:center; z-index:200;';
        modal.innerHTML = `
            <div class="modal-box" style="width:400px; padding:20px;">
                <h3 style="margin:0 0 12px; font-size:calc(16px + var(--font-offset)); color:var(--text-main);">Unsaved Notes</h3>
                <p style="margin:0 0 16px; font-size:calc(13px + var(--font-offset)); color:var(--text-muted);">You have unsaved notes. Save before leaving?</p>
                <div style="display:flex; gap:8px; justify-content:flex-end;">
                    <button class="btn" id="unsaved-cancel" style="padding:8px 14px; background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; color:var(--text-main); cursor:pointer; font-size:calc(13px + var(--font-offset));">Cancel</button>
                    <button class="btn" id="unsaved-leave" style="padding:8px 14px; background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; color:var(--text-main); cursor:pointer; font-size:calc(13px + var(--font-offset));">Leave Without Saving</button>
                    <button class="btn primary" id="unsaved-save" style="padding:8px 14px; background:var(--accent); border:0; border-radius:6px; color:var(--text-main); cursor:pointer; font-size:calc(13px + var(--font-offset)); font-weight:500;">Save & Leave</button>
                </div>
            </div>
        `;
        document.body.appendChild(modal);

        const close = (result: boolean) => {
            modal.remove();
            resolve(result);
        };

        document.getElementById('unsaved-cancel')?.addEventListener('click', () => close(false), { once: true });
        document.getElementById('unsaved-leave')?.addEventListener('click', () => close(true), { once: true });
        document.getElementById('unsaved-save')?.addEventListener('click', () => close(true), { once: true });

        let clickedOut = false;
        modal.addEventListener('mousedown', (e) => { if (e.target === modal) clickedOut = true; });
        modal.addEventListener('mouseup', (e) => {
            if (e.target === modal && clickedOut) close(false);
            clickedOut = false;
        }, { once: true });
    });
}

// ── Book Selector Dropdown ──

let _bookDropdownEl: HTMLElement | null = null;
let _bookDropdownVisible = false;

function toggleBookDropdown(anchor: HTMLElement): void {
    if (_bookDropdownVisible) {
        hideBookDropdown();
        return;
    }
    showBookDropdown(anchor);
}

function showBookDropdown(anchor: HTMLElement): void {
    hideBookDropdown();

    const dropdown = document.createElement('div');
    dropdown.className = 'lyrics-font-dropdown'; // reuse existing dropdown styles

    for (let i = 0; i < _bookFiles.length; i++) {
        const file = _bookFiles[i];
        const item = document.createElement('div');
        item.className = 'lyrics-font-option';
        item.style.cssText = 'padding:6px 12px; cursor:pointer; font-size:calc(13px + var(--font-offset)); color:var(--text-main); display:flex; align-items:center; gap:8px;';
        if (i === _currentFileIndex) {
            item.style.color = 'var(--accent)';
            item.style.fontWeight = '600';
        }
        item.innerHTML = `<i class="fas fa-book" style="font-size:12px; opacity:0.6;"></i> ${escHtml(file.name)}`;

        item.addEventListener('click', (e) => {
            e.stopPropagation();
            if (i !== _currentFileIndex) {
                switchBookFile(i);
            }
            hideBookDropdown();
        });

        dropdown.appendChild(item);
    }

    // Position dropdown above the anchor
    const rect = anchor.getBoundingClientRect();
    dropdown.style.cssText = `position:fixed; left:${rect.left}px; bottom:${window.innerHeight - rect.top + 4}px; background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; padding:4px 0; z-index:10; min-width:160px; max-height:300px; overflow-y:auto; box-shadow:0 4px 12px rgba(0,0,0,0.3);`;
    document.body.appendChild(dropdown);
    _bookDropdownEl = dropdown;
    _bookDropdownVisible = true;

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
            if (_bookDropdownVisible) hideBookDropdown();
            document.removeEventListener('mousedown', closeHandler);
            document.removeEventListener('click', closeHandler);
        }
    };
    setTimeout(() => {
        document.addEventListener('mousedown', closeHandler);
        document.addEventListener('click', closeHandler);
    }, 0);
}

function hideBookDropdown(): void {
    if (_bookDropdownEl) {
        _bookDropdownEl.style.display = 'none';
        _bookDropdownEl.remove();
        _bookDropdownEl = null;
    }
    _bookDropdownVisible = false;
}

async function switchBookFile(fileIndex: number): Promise<void> {
    if (!_currentBookId || fileIndex === _currentFileIndex || fileIndex < 0 || fileIndex >= _bookFiles.length) return;

    const file = _bookFiles[fileIndex];

    // Save current position
    _saveCurrentPosition();

    // Update config with new file path
    if (_currentBookId) {
        _readerState.current_path = file.path;
        scheduleReaderStateSave();
    }
    _currentFileIndex = fileIndex;

    // Update dropdown label
    const bookNameEl = document.getElementById('reader-book-name');
    if (bookNameEl) bookNameEl.textContent = file.name;

    // Reload the reader with the new file
    await openBookReader(_currentBookId);
}

function openBookFilesModal(): void {
    const modal = document.getElementById('book-files-modal') as HTMLElement;
    if (!modal) return;

    const listEl = document.getElementById('book-files-list');
    if (!listEl) return;

    // Render current book files
    renderBookFilesList(listEl);

    modal.style.display = 'flex';

    // Wire close buttons
    document.getElementById('book-files-close')?.addEventListener('click', () => {
        modal.style.display = 'none';
    }, { once: true });
    document.getElementById('book-files-cancel')?.addEventListener('click', () => {
        modal.style.display = 'none';
    }, { once: true });

    // Wire add button
    document.getElementById('book-files-add')?.addEventListener('click', async () => {
        const path = await bridge.pickBookFile();
        if (path) {
            // Extract filename without extension as default name
            const fileName = path.split('/').pop()?.replace(/\.[^.]+$/, '') || 'Book';
            _bookFiles.push({ path, name: fileName });
            renderBookFilesList(listEl);
        }
    }, { once: true });

    // Wire save button
    document.getElementById('book-files-save')?.addEventListener('click', () => {
        // Read updated names from inputs
        const items = listEl.querySelectorAll('[data-file-index]');
        const newFiles: { path: string; name: string }[] = [];
        items.forEach((item) => {
            const idx = parseInt(item.getAttribute('data-file-index') || '0', 10);
            const input = item.querySelector('input') as HTMLInputElement;
            if (input && _bookFiles[idx]) {
                newFiles.push({ path: _bookFiles[idx].path, name: input.value.trim() || _bookFiles[idx].name });
            }
        });
        _bookFiles = newFiles;
        _readerState.files = _bookFiles;
        scheduleReaderStateSave();

        // Update dropdown label
        const bookNameEl = document.getElementById('reader-book-name');
        if (bookNameEl && _currentFileIndex >= 0 && _currentFileIndex < _bookFiles.length) {
            bookNameEl.textContent = _bookFiles[_currentFileIndex].name;
        }

        modal.style.display = 'none';
    }, { once: true });

    // Wire close on outside click
    let clickedOut = false;
    modal.addEventListener('mousedown', (e) => { if (e.target === modal) clickedOut = true; });
    modal.addEventListener('mouseup', (e) => {
        if (e.target === modal && clickedOut) modal.style.display = 'none';
        clickedOut = false;
    }, { once: true });
}

function renderBookFilesList(container: HTMLElement): void {
    container.innerHTML = '';
    _bookFiles.forEach((file, idx) => {
        const row = document.createElement('div');
        row.setAttribute('data-file-index', String(idx));
        row.style.cssText = 'display:flex; align-items:center; gap:8px; padding:8px; margin-bottom:4px; background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; cursor:grab;';
        row.draggable = true;
        row.innerHTML = `
            <i class="fas fa-grip-vertical" style="color:var(--text-muted); cursor:grab;"></i>
            <input type="text" value="${escHtml(file.name)}" style="flex:1; background:var(--bg-panel); border:1px solid var(--border); border-radius:4px; padding:4px 8px; color:var(--text-main); font-size:calc(13px + var(--font-offset));">
            <button class="icon-btn" title="Remove" style="color:var(--text-muted); cursor:pointer; padding:4px;"><i class="fas fa-times"></i></button>
        `;

        // Remove button
        row.querySelector('.icon-btn')?.addEventListener('click', () => {
            _bookFiles.splice(idx, 1);
            renderBookFilesList(container);
        });

        // Drag and drop reorder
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
                const item = _bookFiles.splice(fromIdx, 1)[0];
                _bookFiles.splice(idx, 0, item);
                renderBookFilesList(container);
            }
        });

        container.appendChild(row);
    });
}

/** Re-split content into pages at current settings and re-render the current spread. */
// Guards against overlapping reflows: if a resize/font-change fires again
// while a previous refreshHtmlPagination() is still running (e.g. rapid
// dragging on the font-size slider triggers onFontSizeChange more than
// once, or a resize event lands mid-reflow), we bump this token and the
// in-flight call bails out before touching _htmlPages/_currentPage -
// otherwise two concurrent runs racing to write those shared globals is
// its own source of jank/corruption independent of the sync/async issue.
let _reflowToken = 0;
let _isReflowing = false;
let _lastRenderedWidth = 0;
let _lastRenderedHeight = 0;

async function refreshHtmlPagination(): Promise<void> {
    if (_bookFormat === 'html') _isReflowing = true;
    try {
    if (_bookFormat !== 'html') return;
    const htmlPages = document.getElementById('reader-html-pages');
    if (!htmlPages || _htmlChapters.length === 0) return;

    const myToken = ++_reflowToken;

    // Use the locked fingerprint if debounce is active, otherwise capture fresh
    let fingerprint = _lockedParaId;
    if (!fingerprint) {
        const leftPageHtml = _htmlPages[_currentPage] || '';
        fingerprint = getFirstParagraphId(leftPageHtml);
    }

    // Cancel any in-progress work and reset
    _chapterPages = new Array(_atomCache.length).fill(null);

    const pageHeight = htmlPages.clientHeight;
    const pageWidth = Math.floor(htmlPages.clientWidth / 2);
    const styleTag = document.getElementById('book-style');
    if (styleTag) styleTag.textContent = `${scopedBookCss()}\n${pageBoxCss(pageHeight)}`;

    // Re-paginate all chapters with single-pass measurement
    const progressEl = document.getElementById('reader-loading');
    if (progressEl) {
        progressEl.style.display = 'flex';
        progressEl.innerHTML = '<div style="font-size:14px; color:var(--text-muted);">Reflowing…</div>';
    }
    _htmlPages = [];
    for (let i = 0; i < _atomCache.length; i++) {
        await ensureChapter(i, pageWidth, pageHeight);
    }
    _totalPages = _htmlPages.length;
    if (progressEl) progressEl.style.display = 'none';

    // Find the page that still contains the same paragraph
    const newPage = findPageById(_htmlPages, fingerprint);
    if (newPage >= 0) {
        _currentPage = newPage;
    } else {
        _currentPage = Math.min(_totalPages - 1, Math.max(0, _currentPage));
    }
    // Ensure even boundary for left-page alignment
    if (_currentPage % 2 !== 0) _currentPage = Math.max(0, _currentPage - 1);

    const leftCurrent = document.getElementById('html-left-current');
    const rightCurrent = document.getElementById('html-right-current');
    if (leftCurrent) renderHtmlPage(leftCurrent, _htmlPages[_currentPage] || '');
    if (rightCurrent) renderHtmlPage(rightCurrent, _htmlPages[_currentPage + 1] || '');

    if (_pageTurn) {
        _pageTurn.setTotalPages(_totalPages);
        _pageTurn.setCurrentPage(_currentPage);
    }
    updatePageInfo();

    // Show highlight after reflow completes (2s fade starts from here)
    showHighlightThenFade();
    } finally {
        if (_bookFormat === 'html') _isReflowing = false;
    }
}

function mountToolsPanel(): void {
    const toolsContainer = document.getElementById('reader-tools-panel');
    if (!toolsContainer || !_book) return;
    mountBookToolsPanel(toolsContainer, _book, null, {
        onFontSizePreview: (size) => {
            _fontSizePx = size;
            for (const id of ['html-left-current', 'html-right-current', 'html-left-next', 'html-right-next']) {
                const page = document.getElementById(id);
                if (!page) continue;
                const content = page.querySelector('.book-page-content') as HTMLElement;
                if (content) content.style.fontSize = `${size}px`;
            }
        },
        onFontSizeChange: (size) => {
            _fontSizePx = size;
            config.set('audiobook_font_size', size);
            if (_currentBookId) invalidateBookCache(String(_currentBookId), _currentFileIndex);
            if (!_lockedParaId) {
                const leftPageHtml = _htmlPages[_currentPage] || '';
                _lockedParaId = getFirstParagraphId(leftPageHtml);
            }
            lockParagraphId(_lockedParaId);
            refreshHtmlPagination();
        },
        onFontColorChange: (color) => {
            _fontColor = color;
            config.set('audiobook_font_color', color);
            refreshHtmlPagination();
        },
        onBgColorChange: (color) => {
            _bgColor = color;
            for (const id of ['html-left-current', 'html-right-current', 'html-left-next', 'html-right-next']) {
                const el = document.getElementById(id);
                if (el) el.style.backgroundColor = color;
            }
        },
        onFontFamilyChange: (font) => {
            _fontFamily = font;
            config.set('audiobook_font_family', font);
            if (_currentBookId) invalidateBookCache(String(_currentBookId), _currentFileIndex);
            if (!_lockedParaId) {
                const leftPageHtml = _htmlPages[_currentPage] || '';
                _lockedParaId = getFirstParagraphId(leftPageHtml);
            }
            lockParagraphId(_lockedParaId);
            refreshHtmlPagination();
        },
        onBookChange: (idx) => { switchBookFile(idx); },
    }, _fontFamily, _fontSizePx);
}

function wireControls(book: any): void {
    document.getElementById('reader-back')?.addEventListener('click', async () => {
        // Check for unsaved notes before leaving
        if (_selectedBookmarkId && _bookmarkPanelOpen) {
            const notesInput = document.getElementById('bm-notes') as HTMLTextAreaElement;
            const nameInput = document.getElementById('bm-name') as HTMLInputElement;
            if (notesInput && notesInput.value.trim()) {
                const saved = await bridge.getBookmarks(_currentBookId!, _currentFileIndex);
                const current = saved.find((b: any) => b.id === _selectedBookmarkId);
                const currentNotes = current?.notes || '';
                const currentName = current?.name || '';
                const hasChanges = notesInput.value !== currentNotes || (nameInput?.value || '') !== currentName;
                if (hasChanges) {
                    const proceed = await showUnsavedNotesPrompt();
                    if (!proceed) return;
                    await saveBookmarkNotes();
                }
            }
        }

        closeBookmarkPanel();
        const bookId = _currentBookId;
        cleanup();
        import('./audiobooks-ui.ts').then(m => {
            if (typeof m.showBookDetail === 'function') {
                m.showBookDetail(bookId!);
            } else {
                window.location.hash = '#/audiobooks';
            }
        });
    });

    // Context menu on right-click in reader content
    const readerContent = document.getElementById('reader-content');
    if (readerContent) {
        readerContent.addEventListener('contextmenu', _onReaderContextMenu);
    }

    // Book selector dropdown
    const bookSelectBtn = document.getElementById('reader-book-select');
    const bookNameEl = document.getElementById('reader-book-name');
    if (bookSelectBtn && bookNameEl) {
        // Set initial label
        if (_bookFiles.length > 0 && _currentFileIndex >= 0) {
            bookNameEl.textContent = _bookFiles[_currentFileIndex].name;
        } else {
            bookNameEl.textContent = 'Select Book';
        }

        bookSelectBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleBookDropdown(bookSelectBtn);
        });
    }

    // Edit books button
    document.getElementById('reader-edit-books')?.addEventListener('click', () => {
        openBookFilesModal();
    });

    document.getElementById('reader-bookmark')?.addEventListener('click', () => {
        toggleBookmarkPanel();
    });

    document.getElementById('reader-prev')?.addEventListener('click', async () => {
        if (!_pageTurn || _bookFormat !== 'html') return;
        await _pageTurn.prevPage(renderHtmlPageTurn);
        _currentPage = _pageTurn.getCurrentPage();
        _lockedParaId = '';
        clearHighlight();
        updatePageInfo();
        _saveCurrentPosition();
    });

    document.getElementById('reader-next')?.addEventListener('click', async () => {
        if (!_pageTurn || _bookFormat !== 'html') return;
        await _pageTurn.nextPage(renderHtmlPageTurn);
        _currentPage = _pageTurn.getCurrentPage();
        _lockedParaId = '';
        clearHighlight();
        updatePageInfo();
        _saveCurrentPosition();
    });

    // Page slider - debounce navigation during drag (10ms for responsive feel)
    const slider = document.getElementById('reader-page-slider') as HTMLInputElement;
    let sliderDebounce: ReturnType<typeof setTimeout> | null = null;
    if (slider) {
        slider.addEventListener('input', () => {
            if (sliderDebounce) clearTimeout(sliderDebounce);
            sliderDebounce = setTimeout(async () => {
                const targetPage = parseInt(slider.value, 10);
                if (targetPage === _currentPage || !_pageTurn) return;

                await _pageTurn.goToPage(targetPage, (lp, rp, lc, rc) => renderHtmlPageTurn(lp, rp, lc, rc));
                _currentPage = targetPage;

                _lockedParaId = '';
                clearHighlight();
                updatePageInfo();
                _saveCurrentPosition();
            }, 10);
        });
    }

    document.addEventListener('keydown', _handleKeydown);
}

function _handleKeydown(e: KeyboardEvent): void {
    if (e.key === 'ArrowLeft') document.getElementById('reader-prev')?.click();
    else if (e.key === 'ArrowRight') document.getElementById('reader-next')?.click();
}

function cleanup(): void {
    window.removeEventListener('beforeunload', _onBeforeUnload);
    if (_conversionPollTimer) { clearInterval(_conversionPollTimer); _conversionPollTimer = null; }
    if (_bookmarkNotesTimer) { clearTimeout(_bookmarkNotesTimer); _bookmarkNotesTimer = null; }
    exitBookmarkPlacementMode();
    removeBookmarkPanel();
    hideContextMenu();
    // Remove context menu listener
    const readerContent = document.getElementById('reader-content');
    if (readerContent) {
        readerContent.removeEventListener('contextmenu', _onReaderContextMenu);
    }
    // Restore queue panel if it was collapsed
    document.removeEventListener('mousemove', _onReaderMouseMove);
    const np = document.querySelector<HTMLElement>('.now-playing-panel');
    if (np) {
        np.classList.remove('reader-queue-collapsed', 'active-panel');
    }
    // Restore section overflow
    const section = document.getElementById('section-audiobooks');
    if (section) section.classList.remove('reader-active');
    // Save reading position before teardown
    _saveCurrentPosition();
    _flushReaderState();
    if (_bookSync) { _bookSync.stop(); _bookSync = null; }
    if (_pageTurn) { _pageTurn = null; }
    if (_resizeObserver) { _resizeObserver.disconnect(); _resizeObserver = null; }
    clearHighlight();
    if (_highlightTimer) { clearTimeout(_highlightTimer); _highlightTimer = null; }
    _lockedParaId = '';
    _currentPage = 0;
    _totalPages = 0;
    _bookFormat = '';
    _bookPath = '';
    _currentBookId = null;
    _book = null;
    _htmlPages = [];
    document.removeEventListener('keydown', _handleKeydown);
}
