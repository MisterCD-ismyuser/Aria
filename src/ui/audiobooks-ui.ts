import * as bridge from '../../bridge.js';
import * as config from '../../config.js';
import { escHtml, formatDuration, localUrl } from './shared.js';
import { closeOnOutsideClick } from './modal-helpers.js';
import { withDoubleClickConfirm } from './confirm-button.ts';
import { loadBook, playChapter } from '../../src/player/audiobook-queue-actions.ts';

let _subView = 'grid';
let _currentBookId = 0;
let _books: any[] = [];
let _savedScrollTop = 0;
let _viewMode = 'detailed';
let _editBookId: number | null = null;
let _editImagePath: string = '';

// Live per-chapter progress subscription (book detail chapter list)
let _chapterProgressUnsub: (() => void) | null = null;

// Per-book reader state persisted in SQLite (book files + reading positions).
const _readerStates = new Map<number, any>();
function defaultReaderState(): any {
    return { files: [], files_detected: false, current_path: "", positions: {} };
}
async function loadReaderState(bookId: number): Promise<any> {
    try {
        const parsed = JSON.parse(await bridge.getAudiobookReaderState(bookId));
        const state = {
            files: Array.isArray(parsed?.files) ? parsed.files : [],
            files_detected: parsed?.files_detected === true,
            current_path: String(parsed?.current_path || ""),
            positions: parsed?.positions && typeof parsed.positions === "object" ? parsed.positions : {},
        };
        _readerStates.set(bookId, state);
        return state;
    } catch (_) {
        const state = defaultReaderState();
        _readerStates.set(bookId, state);
        return state;
    }
}
function readerState(bookId: number): any {
    return _readerStates.get(bookId) || defaultReaderState();
}
function saveReaderState(bookId: number, state: any): void {
    _readerStates.set(bookId, state);
    bridge.saveAudiobookReaderState(bookId, JSON.stringify(state));
    document.dispatchEvent(new CustomEvent("audiobook-reader-state-changed", {
        detail: { bookId, state },
    }));
}

const TEMPLATE_WRAPPER = `<div id="audiobooks-content-wrap"
     style="display:flex; flex-direction:column; height:100%; padding:24px 0;">
</div>`;

const EMPTY_STATE = `
<div style="display:flex; flex-direction:column; align-items:center; justify-content:center; height:100%; color:var(--text-muted); text-align:center;">
    <i class="fas fa-book-open" style="font-size: calc(64px + var(--font-offset)); opacity:0.15; margin-bottom:20px;"></i>
    <div style="font-size: calc(22px + var(--font-offset)); font-weight:600; color:var(--text-main); margin-bottom:8px;">No Audiobooks Found</div>
    <div style="font-size: calc(13px + var(--font-offset)); max-width:400px; line-height:1.5; margin-bottom:20px;">
        Add an audiobook folder in Settings to get started.<br>
        Supports MP3, FLAC, WAV, M4B, OGG, AAC, and more.<br>
        For Audible AAX files, use <a href="https://github.com/openaudible/openaudible" target="_blank" style="color:var(--accent);">OpenAudible</a> or
        <a href="https://github.com/rmcrackan/Libation" target="_blank" style="color:var(--accent);">Libation</a> to convert to MP3/M4B first.
    </div>
    <button id="audiobook-scan-btn"
        style="padding:10px 20px; background:var(--accent); border:0; border-radius:6px;
               color:#fff; cursor:pointer; font-size: calc(14px + var(--font-offset));
               font-weight:500; font-family:inherit;">
        <i class="fas fa-folder-open"></i> Add Audiobook Folder
    </button>
</div>`;

export function mountAudiobooks() {
    const section = document.getElementById('section-audiobooks');
    if (!section) return;
    render(section);

    // If bridge wasn't ready yet, re-render when it becomes ready.
    // This handles the race condition where mountAudiobooks() runs before
    // the QWebChannel bridge is initialized (e.g. navigating to #/audiobooks
    // on app start).
    const onBridgeReady = () => {
        if (_books.length === 0 && _subView === 'grid') {
            _books = [];
            loadAndRender(section);
        }
    };
    window.addEventListener('bridge-ready', onBridgeReady, { once: true });

    // Listen for audiobook changes
    window.addEventListener('message', (e) => {
        if (e.data === 'audiobooks-changed') {
            _books = [];
            loadAndRender(section);
        }
    });

    // Also listen for bridge player events
    document.addEventListener('audiobooks-changed', () => {
        _books = [];
        loadAndRender(section);
    });
}

/** Leave the book/reader sub-views back to the audiobooks grid.
 *  Used by the active-nav "go to top" action. */
export function resetAudiobooksToGrid(): void {
    if (_subView === 'grid') return;
    _subView = 'grid';
    _currentBookId = 0;
    _savedScrollTop = 0;
    const section = document.getElementById('section-audiobooks');
    if (section) render(section);
}

function render(section: HTMLElement) {
    section.innerHTML = TEMPLATE_WRAPPER;
    clearChapterProgressSub();
    const wrap = document.getElementById('audiobooks-content-wrap');
    if (!wrap) return;
    import('../ui/scrollbar.js').then(m => m.applyScrollbar(wrap, null, 0, 'aria-scrollbar-main'));
    if (_subView === 'book' && _currentBookId) {
        renderBookDetail(wrap);
    } else if (_subView === 'reader' && _currentBookId) {
        renderReader(wrap);
    } else {
        renderGrid(wrap);
    }
}

async function loadAndRender(section: HTMLElement) {
    if (!bridge.isReady()) {
        // Bridge not ready yet — mountAudiobooks() has a bridge-ready listener
        // that will call us again once the bridge initializes.
        return;
    }
    try {
        const raw = await bridge.getAudiobooks();
        _books = JSON.parse(raw || '[]');
    } catch (_) {
        _books = [];
    }
    render(section);
}

// ── Grid View ─────────────────────────────────────────────────────

function renderGroupedView(grid: HTMLElement): void {
    // Group books by author, then by series within each author
    const byAuthor = new Map<string, any[]>();
    for (const book of _books) {
        const author = book.author || 'Unknown Author';
        if (!byAuthor.has(author)) byAuthor.set(author, []);
        byAuthor.get(author)!.push(book);
    }
    const sortedAuthors = [...byAuthor.entries()].sort((a, b) => a[0].localeCompare(b[0]));

    for (const [author, authorBooks] of sortedAuthors) {
        // Author section header
        const header = document.createElement('div');
        header.style.cssText = 'grid-column:1/-1; font-size:calc(15px + var(--font-offset)); font-weight:600; color:var(--text-main); padding:12px 0 4px; margin-top:4px; border-bottom:1px solid var(--border);';
        header.textContent = `${author}  ·  ${authorBooks.length} book${authorBooks.length !== 1 ? 's' : ''}`;
        grid.appendChild(header);

        // Group by series within author
        const bySeries = new Map<string, any[]>();
        for (const book of authorBooks) {
            const s = book.series || '';
            if (!bySeries.has(s)) bySeries.set(s, []);
            bySeries.get(s)!.push(book);
        }
        const sortedSeries = [...bySeries.entries()].sort((a, b) => a[0].localeCompare(b[0]));

        for (const [series, seriesBooks] of sortedSeries) {
            // Sort books within series by book number, then by title
            seriesBooks.sort((a, b) => {
                const numA = a.book_number || 0;
                const numB = b.book_number || 0;
                if (numA !== numB) return numA - numB;
                return (a.title || '').localeCompare(b.title || '');
            });
            if (series) {
                const sub = document.createElement('div');
                sub.style.cssText = 'grid-column:1/-1; font-size:calc(13px + var(--font-offset)); color:var(--text-muted); padding:6px 0 2px;';
                sub.textContent = series;
                grid.appendChild(sub);
            }
            // Render book cards for this series
            for (const book of seriesBooks) {
                grid.appendChild(buildBookCard(book));
            }
        }
    }
}

async function renderGrid(host: HTMLElement) {
    if (_books.length === 0) {
        try {
            const raw = await bridge.getAudiobooks();
            _books = JSON.parse(raw || '[]');
        } catch (_) {
            _books = [];
        }
    }

    if (_books.length === 0) {
        host.innerHTML = EMPTY_STATE;
        const scanBtn = document.getElementById('audiobook-scan-btn');
        if (scanBtn) {
            scanBtn.addEventListener('click', () => {
                document.getElementById('settings-modal')!.style.display = 'flex';
                document.dispatchEvent(new Event('open-settings'));
                // Navigate to Library tab
                const libraryTab = document.querySelector('.settings-tab[data-tab="library"]') as HTMLElement;
                if (libraryTab) libraryTab.click();
            });
        }
        return;
    }

    host.innerHTML = `
        <div class="library-page-sticky">
            <div style="display:flex; align-items:center; gap:16px; margin-bottom:16px;">
                <h3 style="margin:0; font-size: calc(18px + var(--font-offset)); font-weight:600; color:var(--text-main);">Audiobooks</h3>
                <div class="library-search-bar">
                    <i class="fas fa-search"></i>
                    <input type="text" id="audiobook-search" placeholder="Search audiobooks...">
                </div>
            </div>
            <div class="library-status-bar" style="margin:0; padding:4px 0 6px; border-bottom:1px solid var(--border); display:flex; justify-content:space-between; align-items:center;">
                <span id="audiobook-count">${_books.length} book${_books.length !== 1 ? 's' : ''}</span>
                <div style="display:flex; gap:4px;">
                    <button class="view-toggle-btn active" id="audiobook-view-grouped" title="Grouped View"><i class="fas fa-layer-group"></i></button>
                    <button class="view-toggle-btn" id="audiobook-view-detailed" title="All Books"><i class="fas fa-grip"></i></button>
                </div>
            </div>
        </div>
        <div id="audiobooks-grid" class="artist-grid"></div>
    `;

    const grid = document.getElementById('audiobooks-grid');
    if (!grid) return;

    _viewMode = config.get('audiobook_view_mode', 'grouped');

    if (_viewMode === 'grouped') {
        renderGroupedView(grid);
    } else {
        for (const book of _books) {
            const card = buildBookCard(book);
            grid.appendChild(card);
        }
    }

    // View toggle buttons
    const groupedBtn = document.getElementById('audiobook-view-grouped');
    const detailedBtn = document.getElementById('audiobook-view-detailed');
    if (groupedBtn && detailedBtn) {
        const updateToggleUI = () => {
            groupedBtn.classList.toggle('active', _viewMode === 'grouped');
            detailedBtn.classList.toggle('active', _viewMode === 'detailed');
        };
        updateToggleUI();

        groupedBtn.addEventListener('click', () => {
            _viewMode = 'grouped';
            config.set('audiobook_view_mode', _viewMode);
            config.save();
            renderGrid(host);
        });

        detailedBtn.addEventListener('click', () => {
            _viewMode = 'detailed';
            config.set('audiobook_view_mode', _viewMode);
            config.save();
            renderGrid(host);
        });
    }

    // Search functionality
    const searchInput = document.getElementById('audiobook-search') as HTMLInputElement;
    if (searchInput) {
        let debounce: ReturnType<typeof setTimeout>;
        searchInput.addEventListener('input', () => {
            clearTimeout(debounce);
            debounce = setTimeout(() => {
                const q = searchInput.value.toLowerCase().trim();
                const filtered = q ? _books.filter(b => b.title.toLowerCase().includes(q) || (b.author || '').toLowerCase().includes(q) || (b.series || '').toLowerCase().includes(q)) : _books;
                grid.innerHTML = '';
                if (_viewMode === 'grouped' && !q) {
                    renderGroupedView(grid);
                } else {
                    for (const book of filtered) {
                        grid.appendChild(buildBookCard(book));
                    }
                }
                const countEl = document.getElementById('audiobook-count');
                if (countEl) countEl.textContent = `${filtered.length} book${filtered.length !== 1 ? 's' : ''}`;
            }, 200);
        });
    }
}

function buildBookCard(book: any): HTMLElement {
    const card = document.createElement('div');
    card.className = 'artist-card';
    card.style.cursor = 'pointer';

    const src = book.cover_art
        ? localUrl(book.cover_art)
        : '';

    const coverHtml = src
        ? `<img src="${src}" style="width:100%; height:100%; object-fit:cover;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><i class="fas fa-book-open" style="display:none; color:var(--text-muted); font-size: calc(16px + var(--font-offset));"></i>`
        : `<i class="fas fa-book-open" style="color:var(--text-muted); font-size: calc(36px + var(--font-offset));"></i>`;

    const duration = book.duration_ms ? formatDuration(book.duration_ms) : '';
    const pct = Math.max(0, Math.min(100, book.progress_pct || 0));

    card.innerHTML = `
        <div class="artist-card-cover">
            ${coverHtml}
            <div class="ab-card-progress"><div class="ab-card-fill" style="width:${pct}%"></div></div>
        </div>
        <div class="artist-card-info">
            <div class="artist-card-name" title="${escHtml(book.title)}">${escHtml(book.title)}</div>
            <div class="artist-card-meta">${escHtml(book.author || 'Unknown Author')}</div>
            ${duration ? `<div class="artist-card-meta">${duration} · ${book.chapter_count || 0} chapters</div>` : ''}
        </div>
    `;

    card.addEventListener('click', () => {
        const lc = document.getElementById('library-content');
        _savedScrollTop = lc?.scrollTop || 0;
        _currentBookId = book.id;
        _subView = 'book';
        const section = document.getElementById('section-audiobooks');
        if (section) render(section);
    });

    return card;
}

// ── One-time save handler for edit modal ──
let _saveWired = false;
function wireSaveHandler(): void {
    if (_saveWired) return;
    _saveWired = true;
    document.addEventListener('click', async (e) => {
        const saveBtn = (e.target as HTMLElement).closest('#audiobook-edit-save');
        if (!saveBtn) return;
        if (_editBookId === null) { console.log('[aria-player] [audiobooks] save: _editBookId is null'); return; }
        const book = _books.find((b: any) => b.id === _editBookId);

        const titleInput = document.getElementById('audiobook-edit-title') as HTMLInputElement;
        const authorInput = document.getElementById('audiobook-edit-author') as HTMLInputElement;
        const seriesInput = document.getElementById('audiobook-edit-series') as HTMLInputElement;
        const numberInput = document.getElementById('audiobook-edit-number') as HTMLInputElement;
        const descTextarea = document.getElementById('audiobook-edit-description') as HTMLTextAreaElement;

        const newTitle = titleInput?.value.trim() || book?.title || '';
        const newAuthor = authorInput?.value.trim() || book?.author || '';
        const newSeries = seriesInput?.value.trim() || book?.series || '';
        const newNumber = numberInput?.value ? parseFloat(numberInput.value) : book?.book_number || 0;
        const newDesc = descTextarea?.value.trim() || '';

        try {
            const coverArt = _editImagePath || book?.cover_art || '';
            await bridge.updateAudiobook(_editBookId, newTitle, newAuthor, newSeries, newNumber, newDesc, coverArt);

            if (book) {
                book.cover_art = coverArt;
                book.title = newTitle;
                book.author = newAuthor;
                book.series = newSeries;
                book.book_number = newNumber;
                book.description = newDesc;
                const idx = _books.findIndex((b: any) => b.id === _editBookId);
                if (idx >= 0) {
                    _books[idx].title = newTitle;
                    _books[idx].author = newAuthor;
                    _books[idx].series = newSeries;
                    _books[idx].book_number = newNumber;
                    _books[idx].cover_art = coverArt;
                }
            }

            const banner = document.getElementById('audiobook-banner');
            if (banner && _editImagePath) {
                banner.style.backgroundImage = `url('${localUrl(_editImagePath)}')`;
            }
            const bannerContent = document.querySelector('#audiobook-banner > div:last-child');
            if (bannerContent) {
                const divs = bannerContent.querySelectorAll(':scope > div');
                if (divs.length >= 2) {
                    divs[0].textContent = newTitle;
                    divs[1].textContent = newAuthor;
                }
            }
            const descDiv = document.getElementById('audiobook-description');
            if (descDiv) descDiv.textContent = newDesc;

        } catch (_) {}
    });
}
wireSaveHandler();

// ── Book Detail View ──────────────────────────────────────────────

async function renderBookDetail(host: HTMLElement) {
    let book: any = null;
    try {
        const raw = await bridge.getAudiobook(_currentBookId);
        book = JSON.parse(raw || 'null');
    } catch (_) {}

    if (!book) {
        _subView = 'grid';
        render(document.getElementById('section-audiobooks')!);
        return;
    }

    await loadReaderState(book.id);

    // Defer conversion check to after render - non-blocking
    let bookFilePath: string | null = null;
    let bookFileIndex = 0;
    Promise.resolve().then(async () => {
        const customPath = readerState(book.id).current_path as string;
        bookFilePath = customPath || await bridge.getBookForAudiobook(book.id, 0);
        if (!bookFilePath) {
            const btn = document.getElementById('ab-begin-reading');
            if (btn) {
                btn.innerHTML = '<i class="fas fa-exclamation-circle"></i> No Books found';
            }
            return;
        }

        const storedFiles = readerState(book.id).files as { path: string; name: string }[];
        const fileIdx = storedFiles.findIndex((f: any) => f.path === bookFilePath);
        bookFileIndex = fileIdx >= 0 ? fileIdx : 0;

        const cacheValid = await bridge.isBookCacheValid(book.id, bookFilePath, bookFileIndex);
        if (!cacheValid) {
            bridge.startBookConversionPriority(book.id, bookFilePath, bookFileIndex);
            // Poll for completion
            const poll = setInterval(async () => {
                const done = await bridge.isBookCacheValid(book.id, bookFilePath, bookFileIndex);
                if (done) {
                    clearInterval(poll);
                    const btn = document.getElementById('ab-begin-reading');
                    if (btn) {
                        btn.removeAttribute('disabled');
                        btn.style.background = 'var(--text-main)';
                        btn.style.color = 'var(--bg-dark)';
                        btn.style.cursor = 'pointer';
                        btn.style.opacity = '1';
                        btn.innerHTML = '<i class="fas fa-book-reader"></i> Begin Reading';
                    }
                }
            }, 2000);
        } else {
                const btn = document.getElementById('ab-begin-reading');
                if (btn) {
                    btn.removeAttribute('disabled');
                    btn.style.background = 'var(--text-main)';
                    btn.style.color = 'var(--bg-dark)';
                    btn.style.cursor = 'pointer';
                    btn.style.opacity = '1';
                    btn.innerHTML = '<i class="fas fa-book-reader"></i> Begin Reading';
            }
        }
    });

    const chapters = book.chapters || [];
    const src = book.cover_art
        ? localUrl(book.cover_art)
        : '';

    // "Resume {latest chapter}" when the book is partially listened: the resume
    // chapter is the furthest chapter with any progress (same rule loadBook
    // uses). Fully-completed books show "Play Now" (start over) instead.
    const bookFullyDone = (book.progress_pct || 0) >= 100;
    let resumeTitle = '';
    if (!bookFullyDone) {
        for (let j = chapters.length - 1; j >= 0; j--) {
            const ch = chapters[j];
            if (ch.progress_completed || (ch.progress_ms || 0) > 0) {
                resumeTitle = ch.title || '';
                break;
            }
        }
    }
    const playNowLabel = resumeTitle ? `Resume ${escHtml(resumeTitle)}` : 'Play Now';

    const coverHtml = src
        ? `<img src="${src}" style="width:100%; height:100%; object-fit:cover;">`
        : `<i class="fas fa-book-open" style="color:var(--text-muted); font-size: calc(48px + var(--font-offset));"></i>`;

    const duration = book.duration_ms ? formatDuration(book.duration_ms) : '';

    host.innerHTML = `
        <!-- Back Button -->
        <button id="audiobook-back"
            style="background:none; border:none; color:var(--accent); cursor:pointer;
                   font-size: calc(15px + var(--font-offset)); padding:0;
                   margin-bottom:-28px; align-self:flex-start;
                   display:flex; align-items:center; gap:4px;
                   position:relative; z-index:2;
                    text-shadow: var(--text-shadow);">
            <i class="fas fa-chevron-left"></i> All Audiobooks
        </button>

        <!-- Banner (full-bleed like artist detail) -->
        <div id="audiobook-banner"
            style="position:relative; margin:-24px -32px 16px -32px;
                   aspect-ratio:3/1; min-height:300px; max-height:400px;
                   flex-shrink:0;
                   background-size:cover; background-position:center;
                   background-color:var(--bg-dark);
                   display:flex; align-items:flex-end;
                   ${src ? `background-image:url('${src}');` : ''}">

            <!-- Gradient Overlay (same as artist detail) -->
            <div class="artist-banner-overlay" style="position:absolute; inset:0;
                        background:linear-gradient(to top, rgba(0,0,0,0.8) 0%, rgba(0,0,0,0.15) 100%);
                        pointer-events:none;"></div>

            <!-- Edit Button (same position as artist detail) -->
            <button id="audiobook-edit-btn"
                style="position:absolute; top:16px; right:48px; z-index:2;
                       width:32px; height:32px; border-radius:6px;
                       background:rgba(0,0,0,0.5);
                       border:1px solid rgba(255,255,255,0.2);
                       color:rgba(255,255,255,0.8); cursor:pointer;
                       font-size: calc(14px + var(--font-offset));
                       display:flex; align-items:center; justify-content:center;
                       backdrop-filter:blur(4px);">
                <i class="fas fa-pen"></i>
            </button>

            <!-- Text Content (z-index:1 above overlay) -->
            <div style="position:relative; z-index:1; padding:32px 48px; width:100%;">
                <div style="font-size: calc(36px + var(--font-offset)); font-weight:800; color:#fff;
                            text-shadow:var(--text-shadow);
                            margin-bottom:8px;">
                    ${escHtml(book.title)}
                </div>
                <div style="font-size: calc(16px + var(--font-offset)); color:var(--accent);
                            text-shadow:var(--text-shadow);">
                    ${escHtml(book.author || 'Unknown Author')}
                </div>
                <div id="audiobook-description"
                    style="font-size: calc(14px + var(--font-offset)); color:rgba(255,255,255,0.85);
                            line-height:1.5; max-height:80px; overflow:hidden; margin-top:8px;
                            text-shadow:var(--text-shadow);">
                </div>
                <div id="audiobook-author-link" style="margin-top:6px; display:none;"></div>
                <div style="font-size: calc(14px + var(--font-offset)); color:rgba(255,255,255,0.6);
                            text-shadow:var(--text-shadow);
                            margin-top:8px;">
                    ${duration} · ${chapters.length} chapter${chapters.length !== 1 ? 's' : ''}
                    ${book.narrator ? ` · Narrated by ${escHtml(book.narrator)}` : ''}
                </div>
            </div>
        </div>

        <!-- Action Buttons -->
        <div style="display:flex; gap:8px; margin-bottom:24px; flex-wrap:wrap; align-items:center;">
            <button id="ab-play-now"
                style="display:flex; align-items:center; gap:6px;
                       padding:10px 20px; background:var(--accent); border:0;
                       border-radius:6px; color:#fff; cursor:pointer;
                       font-size: calc(14px + var(--font-offset));
                       font-weight:500; font-family:inherit; max-width:100%;">
                <i class="fas fa-play"></i>
                <span title="${resumeTitle ? escHtml(resumeTitle) : ''}"
                    style="max-width:260px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; display:inline-block;">${playNowLabel}</span>
            </button>
            <button id="ab-begin-reading"
                disabled
                style="display:flex; align-items:center; gap:6px;
                       padding:10px 20px; background:var(--bg-dark);
                       border:1px solid var(--border); border-radius:6px;
                       color:var(--text-muted);
                       cursor:not-allowed;
                       font-size: calc(14px + var(--font-offset));
                       font-weight:500; font-family:inherit;
                       opacity:0.5;">
                <i class="fas fa-spinner fa-spin"></i> Loading Book…
            </button>
            <div style="margin-left:auto; display:flex; align-items:center; gap:6px;">
                <button class="tool-font-btn" id="ab-book-select" style="min-width:120px; justify-content:space-between;">
                    <span id="ab-book-name">Select Book</span>
                    <i class="fas fa-chevron-down" style="font-size:10px; opacity:0.6;"></i>
                </button>
                <button id="ab-edit-books" title="Edit book files" style="background:none; border:none; color:var(--text-muted); cursor:pointer; font-size:calc(14px + var(--font-offset)); padding:4px 8px; display:flex; align-items:center; border-radius:4px; transition:color 0.15s;">
                    <i class="fas fa-pen"></i>
                </button>
            </div>
        </div>

        <!-- Chapters Section -->
        <div style="margin-bottom:24px;">
            <h3 style="margin:0 0 12px; font-size: calc(16px + var(--font-offset));
                       font-weight:600; color:var(--text-main);">
                Chapters
            </h3>
            <div id="audiobook-chapters" class="artist-top-songs"></div>
        </div>
    `;

    // Render chapter rows
    const chaptersContainer = document.getElementById('audiobook-chapters');
    if (chaptersContainer) {
        chapters.forEach((ch: any, i: number) => {
            const row = buildChapterRow(ch, book, i);
            chaptersContainer.appendChild(row);
        });
        setupChapterLiveProgress(book.id);
    }

    // Fetch cover art online if missing
    if (!book.cover_art && book.id) {
        try {
            const coverPath = await bridge.fetchAudiobookCover(book.id);
            if (coverPath) {
                book.cover_art = coverPath;
                const newSrc = localUrl(coverPath);
                const banner = document.getElementById('audiobook-banner');
                if (banner) banner.style.backgroundImage = `url('${newSrc}')`;
            }
        } catch (_) {}
    }

    // Show book info in banner or fetch from Wikipedia
    if (book.title) {
        const descDiv = document.getElementById('audiobook-description');
        const linkDiv = document.getElementById('audiobook-author-link');

        // Check cache first
        if (book.wiki_description && descDiv) {
            descDiv.textContent = book.wiki_description;
            if (book.wiki_description_url && linkDiv) {
                linkDiv.style.display = '';
                linkDiv.innerHTML = `<a href="${book.wiki_description_url}" target="_blank"
                    style="color:rgba(255,255,255,0.5); font-size: calc(11px + var(--font-offset));
                           text-decoration:none; text-shadow:var(--text-shadow);">
                    Read more on Wikipedia →</a>`;
            }
        } else if (book.description && descDiv) {
            descDiv.textContent = book.description;
        } else if (descDiv) {
            // Not cached yet - fetch from Wikipedia
            try {
                const raw = await bridge.wikipediaExtract(book.title);
                const bookInfo = JSON.parse(raw || 'null');
                if (bookInfo && bookInfo.extract) {
                    bridge.saveWikiDescription(book.id, bookInfo.extract, bookInfo.url);
                    book.wiki_description = bookInfo.extract;
                    book.wiki_description_url = bookInfo.url;
                    descDiv.textContent = bookInfo.extract;
                    if (bookInfo.url && linkDiv) {
                        linkDiv.style.display = '';
                        linkDiv.innerHTML = `<a href="${bookInfo.url}" target="_blank"
                            style="color:rgba(255,255,255,0.5); font-size: calc(11px + var(--font-offset));
                                   text-decoration:none; text-shadow:var(--text-shadow);">
                            Read more on Wikipedia →</a>`;
                    }
                }
            } catch (_) {}
        }
    }

    // Wire up edit button
    wireAudiobookEditModal(host, book);

    // Wire up buttons
    document.getElementById('audiobook-back')?.addEventListener('click', () => {
        _subView = 'grid';
        const section = document.getElementById('section-audiobooks');
        if (section) render(section);
    });

    document.getElementById('ab-play-now')?.addEventListener('click', async () => {
        if (chapters.length === 0) return;
        await loadBook(book.id);
    });

    document.getElementById('ab-begin-reading')?.addEventListener('click', async () => {
        const { openBookReader } = await import('./book-reader.ts');
        await openBookReader(book.id);
    });

    // Wire up book selector dropdown (reuse reader's dropdown logic)
    const abBookSelectBtn = document.getElementById('ab-book-select');
    const abBookNameEl = document.getElementById('ab-book-name');
    if (abBookSelectBtn && abBookNameEl) {
        // Load book files
        const reader = readerState(book.id);
        let bookFiles = reader.files as { path: string; name: string }[];
        const wasDetected = reader.files_detected === true;
        if (bookFiles.length === 0 && !wasDetected && book.folder_path) {
            bookFiles = await bridge.listBookFiles(book.folder_path);
            if (bookFiles.length > 0) {
                reader.files = bookFiles;
            }
            reader.files_detected = true;
            saveReaderState(book.id, reader);
        }
        const currentPath = reader.current_path as string;
        let currentIdx = bookFiles.findIndex(f => f.path === currentPath);
        if (currentIdx < 0) currentIdx = 0;

        // Set initial label
        if (bookFiles.length > 0 && currentIdx >= 0) {
            abBookNameEl.textContent = bookFiles[currentIdx].name;
        }

        abBookSelectBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            // Re-read state so modal changes are reflected
            const freshState = readerState(book.id);
            const freshFiles = freshState.files as { path: string; name: string }[];
            const freshPath = freshState.current_path as string;
            let freshIdx = freshFiles.findIndex(f => f.path === freshPath);
            if (freshIdx < 0) freshIdx = 0;
            if (freshFiles.length > 0) {
                currentIdx = freshIdx;
                bookFiles = freshFiles;
                if (abBookNameEl) abBookNameEl.textContent = freshFiles[freshIdx] ? freshFiles[freshIdx].name : 'Select book file';
            }
            showBookDropdownDetail(abBookSelectBtn, book, bookFiles, currentIdx, async (newIdx) => {
                currentIdx = newIdx;
                if (abBookNameEl) abBookNameEl.textContent = bookFiles[newIdx].name;
                const selectedState = readerState(book.id);
                selectedState.current_path = bookFiles[newIdx].path;
                saveReaderState(book.id, selectedState);

                // Start conversion for the newly selected file
                const newPath = bookFiles[newIdx].path;
                const cached = await bridge.isBookCacheValid(book.id, newPath, newIdx);
                const btn = document.getElementById('ab-begin-reading');
                if (cached) {
                        if (btn) {
                            btn.removeAttribute('disabled');
                            btn.style.background = 'var(--text-main)';
                            btn.style.color = 'var(--bg-dark)';
                            btn.style.cursor = 'pointer';
                            btn.style.opacity = '1';
                            btn.innerHTML = '<i class="fas fa-book-reader"></i> Begin Reading';
                        }
                    } else {
                        bridge.startBookConversionPriority(book.id, newPath, newIdx);
                        if (btn) {
                            btn.setAttribute('disabled', 'disabled');
                            btn.style.background = 'var(--bg-panel)';
                            btn.style.color = 'var(--text-muted)';
                            btn.style.cursor = 'default';
                            btn.style.opacity = '0.5';
                            btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Loading Book…';
                        }
                        // Poll for completion
                        const poll = setInterval(async () => {
                            const done = await bridge.isBookCacheValid(book.id, newPath, newIdx);
                            if (done) {
                                clearInterval(poll);
                                const b = document.getElementById('ab-begin-reading');
                                if (b) {
                                    b.removeAttribute('disabled');
                                    b.style.background = 'var(--text-main)';
                                    b.style.color = 'var(--bg-dark)';
                                    b.style.cursor = 'pointer';
                                    b.style.opacity = '1';
                                    b.innerHTML = '<i class="fas fa-book-reader"></i> Begin Reading';
                                }
                            }
                        }, 2000);
                }
            });
        });
    }

    // Wire up edit books button
    document.getElementById('ab-edit-books')?.addEventListener('click', () => {
        openBookFilesModalDetail(book);
    });
}

function buildChapterRow(chapter: any, book: any, index: number): HTMLElement {
    const row = document.createElement('div');
    row.className = 'artist-song-row ab-chapter-row' + (chapter.progress_completed ? ' ab-chapter-completed' : '');
    row.style.cursor = 'pointer';
    row.dataset.chapterId = String(chapter.id);
    row.dataset.chapterIndex = String(index);

    const dur = chapter.duration_ms ? formatDuration(chapter.duration_ms) : '';
    const pct = chapter.progress_completed
        ? 100
        : (chapter.duration_ms ? Math.min(100, ((chapter.progress_ms || 0) / chapter.duration_ms) * 100) : 0);
    const transIcon = chapter.has_transcription
        ? '<i class="fas fa-file-alt" style="color:var(--accent); margin-left:6px; font-size:calc(11px + var(--font-offset));" title="Transcribed"></i>'
        : '';
    const checkIcon = chapter.progress_completed
        ? '<i class="fas fa-check ab-chapter-check" title="Completed"></i>'
        : '';

    row.innerHTML = `
        <span class="artist-song-num">${chapter.chapter_num}</span>
        <div class="artist-song-cover" style="position:relative; width:32px; height:32px; border-radius:3px; overflow:hidden; flex-shrink:0; background:var(--bg-dark); display:flex; align-items:center; justify-content:center;">
            <i class="fas fa-book-open" style="color:var(--text-muted); font-size:14px;"></i>
            <div class="play-overlay"><i class="fas fa-play" style="margin-left:2px;"></i></div>
        </div>
        <div class="ab-chapter-main">
            <span class="artist-song-title" title="${escHtml(chapter.title)}">${checkIcon}${escHtml(chapter.title)}${transIcon}</span>
            <div class="ab-chapter-progress"><div class="ab-chapter-fill" style="width:${pct}%"></div></div>
        </div>
        <span class="artist-song-dur">${dur}</span>
    `;

    row.addEventListener('click', async () => {
        // Load book if not already loaded, then play this chapter
        const { getAudiobookState } = await import('../../src/player/audiobook-queue.ts');
        const abState = getAudiobookState();
        if (abState.bookId !== book.id) {
            // Book not loaded yet - load it but DON'T auto-play (resume)
            const raw = await bridge.getAudiobook(book.id);
            const bookData = JSON.parse(raw || 'null');
            if (!bookData || !bookData.chapters) return;
            const { setAudiobookState } = await import('../../src/player/audiobook-queue.ts');
            setAudiobookState({
                bookId: bookData.id,
                bookTitle: bookData.title || '',
                bookAuthor: bookData.author || '',
                bookCover: bookData.cover_art || '',
                chapters: bookData.chapters,
                currentChapterIndex: 0,
                isPlaying: false,
                positionMs: 0,
            });
        }
        // Find chapter index from loaded state
        const loaded = getAudiobookState();
        const idx = loaded.chapters.findIndex((ch: any) => ch.id === chapter.id);
        if (idx >= 0) {
            playChapter(idx);
        }
    });

    return row;
}

// ── Live per-chapter progress ────────────────────────────────────

function clearChapterProgressSub(): void {
    if (_chapterProgressUnsub) { _chapterProgressUnsub(); _chapterProgressUnsub = null; }
}

/** Subscribe to the audiobook player so the current chapter's bar fills in
 *  real time. (Previously this also stamped the previous chapter as completed
 *  on any switch - that was wrong: a partially-listened chapter stayed partial.) */
function setupChapterLiveProgress(bookId: number): void {
    clearChapterProgressSub();
    import('../../src/player/audiobook-queue.ts').then(m => {
        if (_subView !== 'book' || _currentBookId !== bookId) return;
        _chapterProgressUnsub = m.subscribeAudiobook((s: any) => {
            const container = document.getElementById('audiobook-chapters');
            if (!container || s.bookId !== bookId) return;
            const rows = Array.from(container.querySelectorAll<HTMLElement>('.ab-chapter-row'));

            // Live fill for the current chapter
            const curIdx = s.currentChapterIndex;
            const current = s.chapters[curIdx];
            const row = rows.find(r => Number(r.dataset.chapterId) === current?.id);
            if (row) {
                const { pos, dur } = m.getChapterPosition();
                const fill = row.querySelector<HTMLElement>('.ab-chapter-fill');
                if (fill) fill.style.width = (dur > 0 ? Math.min(100, (pos / dur) * 100) : 0) + '%';
            }
        });
    });
}

// ── Reader View ───────────────────────────────────────────────────

async function renderReader(host: HTMLElement) {
    let book: any = null;
    try {
        const raw = await bridge.getAudiobook(_currentBookId);
        book = JSON.parse(raw || 'null');
    } catch (_) {}

    if (!book) {
        _subView = 'grid';
        render(document.getElementById('section-audiobooks')!);
        return;
    }

    const chapters = book.chapters || [];
    let firstChapterWithText: any = null;
    let firstTranscription = '';

    // Find first chapter with transcription
    for (const ch of chapters) {
        if (ch.has_transcription) {
            firstChapterWithText = ch;
            try {
                const raw = await bridge.getChapterTranscription(ch.id);
                const trans = JSON.parse(raw || 'null');
                if (trans && trans.content) {
                    firstTranscription = trans.content;
                    break;
                }
            } catch (_) {}
        }
    }

    host.innerHTML = `
        <!-- Header -->
        <div style="display:flex; align-items:center; gap:12px; margin-bottom:20px; padding-bottom:12px; border-bottom:1px solid var(--border);">
            <button id="reader-back"
                style="background:none; border:none; color:var(--accent); cursor:pointer;
                       font-size: calc(15px + var(--font-offset)); padding:0;
                       display:flex; align-items:center; gap:4px;
                       text-shadow: var(--text-shadow);">
                <i class="fas fa-chevron-left"></i> Back
            </button>
            <div style="flex:1; min-width:0;">
                <div style="font-size: calc(18px + var(--font-offset)); font-weight:600; color:var(--text-main);
                            white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
                    ${escHtml(book.title)}
                </div>
                <div style="font-size: calc(13px + var(--font-offset)); color:var(--text-muted);">
                    ${escHtml(book.author || 'Unknown Author')}
                </div>
            </div>
        </div>

        <div style="display:flex; gap:20px; height:calc(100% - 70px);">
            <!-- Chapter Sidebar -->
            <div id="reader-chapter-list" style="width:240px; flex-shrink:0; overflow-y:auto; padding-right:8px;">
                <div style="font-size: calc(14px + var(--font-offset)); font-weight:600; color:var(--text-main); margin-bottom:12px;">
                    Chapters
                </div>
            </div>

            <!-- Content Area -->
            <div id="reader-content" style="flex:1; overflow-y:auto; padding:0 16px;">
                <div id="reader-text" style="font-size: calc(16px + var(--font-offset)); line-height:1.8; color:var(--text-main); white-space:pre-wrap;">
                    ${firstTranscription ? escHtml(firstTranscription) : '<span style="color:var(--text-muted);">No transcription available for this chapter.</span>'}
                </div>
            </div>
        </div>
    `;

    // Render chapter list
    const chapterList = document.getElementById('reader-chapter-list');
    if (chapterList) {
        for (const ch of chapters) {
            const item = document.createElement('div');
            item.className = 'reader-chapter-item';
            item.style.cssText = `padding:8px 10px; border-radius:6px; cursor:pointer; margin-bottom:2px;
                font-size: calc(13px + var(--font-offset)); color:var(--text-muted);
                transition: background 0.15s;`;
            if (ch.id === firstChapterWithText?.id) {
                item.style.background = 'var(--bg-panel-hover)';
                item.style.color = 'var(--text-main)';
            }
            item.innerHTML = `
                <div style="font-weight:500;">${escHtml(ch.title)}</div>
                <div style="font-size:calc(11px + var(--font-offset)); opacity:0.7;">
                    ${ch.has_transcription ? '<i class="fas fa-check-circle" style="color:var(--accent);"></i> Transcribed' : 'No text'}
                </div>
            `;
            item.addEventListener('click', async () => {
                // Update active state
                chapterList.querySelectorAll('.reader-chapter-item').forEach((el: any) => {
                    el.style.background = '';
                    el.style.color = 'var(--text-muted)';
                });
                item.style.background = 'var(--bg-panel-hover)';
                item.style.color = 'var(--text-main)';

                // Load transcription
                const textEl = document.getElementById('reader-text');
                if (textEl) {
                    if (ch.has_transcription) {
                        try {
                            const raw = await bridge.getChapterTranscription(ch.id);
                            const trans = JSON.parse(raw || 'null');
                            textEl.textContent = trans?.content || 'No transcription content.';
                        } catch (_) {
                            textEl.textContent = 'Failed to load transcription.';
                        }
                    } else {
                        textEl.textContent = 'No transcription available for this chapter.';
                    }
                }
            });
            chapterList.appendChild(item);
        }
        applyScrollbar(chapterList, null, 0, 'aria-scrollbar-main');
    }

    // Back button
    document.getElementById('reader-back')?.addEventListener('click', () => {
        _subView = 'book';
        const section = document.getElementById('section-audiobooks');
        if (section) render(section);
    });
}

function wireAudiobookEditModal(host: HTMLElement, book: any) {
    const editBtn = document.getElementById('audiobook-edit-btn');
    if (!editBtn) return;

    _editImagePath = book.cover_art || '';

    editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        _editImagePath = book.cover_art || '';
        _editBookId = book.id;
        openEditModal();
    });

    function openEditModal() {
        const modal = document.getElementById('audiobook-edit-modal') as HTMLElement;
        if (!modal) return;

        // Pre-fill image preview from current banner background
        const banner = document.getElementById('audiobook-banner') as HTMLElement;
        const preview = modal.querySelector('#audiobook-edit-preview') as HTMLElement;
        const img = modal.querySelector('#audiobook-edit-img') as HTMLImageElement;
        const placeholder = preview?.querySelector('.fa-book-open') as HTMLElement;
        if (banner && img && preview) {
            const bg = banner.style.backgroundImage;
            if (bg && bg !== 'none') {
                const urlMatch = bg.match(/url\(['"]?(.+?)['"]?\)/);
                if (urlMatch) {
                    img.src = urlMatch[1];
                    img.style.display = '';
                    if (placeholder) placeholder.style.display = 'none';
                    _editImagePath = decodeURI(urlMatch[1].replace('/local/', ''));
                }
            }
        }

        // Pre-fill fields
        const titleInput = modal.querySelector('#audiobook-edit-title') as HTMLInputElement;
        const authorInput = modal.querySelector('#audiobook-edit-author') as HTMLInputElement;
        const seriesInput = modal.querySelector('#audiobook-edit-series') as HTMLInputElement;
        const numberInput = modal.querySelector('#audiobook-edit-number') as HTMLInputElement;
        const descTextarea = modal.querySelector('#audiobook-edit-description') as HTMLTextAreaElement;

        if (titleInput) titleInput.value = book.title || '';
        if (authorInput) authorInput.value = book.author || '';
        if (seriesInput) seriesInput.value = book.series || '';
        if (numberInput) numberInput.value = book.book_number ? String(book.book_number) : '';
        if (descTextarea) descTextarea.value = book.wiki_description || book.description || '';

        // Clear wiki search state
        const wikiSearch = modal.querySelector('#audiobook-edit-wiki-search') as HTMLInputElement;
        const wikiResults = modal.querySelector('#audiobook-edit-wiki-results') as HTMLElement;
        if (wikiSearch) wikiSearch.value = '';
        if (wikiResults) { wikiResults.style.display = 'none'; wikiResults.innerHTML = ''; }

        modal.style.display = 'flex';

        // Apply custom scrollbar to description textarea
        const descEl = modal.querySelector('#audiobook-edit-description') as HTMLElement;
        if (descEl) {
            import('../ui/scrollbar.js').then(m => m.applyScrollbar(descEl));
        }
        // Apply custom scrollbar to modal content
        const modalContent = modal.querySelector('.modal-content') as HTMLElement;
        if (modalContent) {
            import('../ui/scrollbar.js').then(m => m.applyScrollbar(modalContent));
        }
    }

    function updateEditPreview(imagePath: string) {
        if (!imagePath) return;
        _editImagePath = imagePath;
        const modal = document.getElementById('audiobook-edit-modal');
        if (!modal) return;
        const img = modal.querySelector('#audiobook-edit-img') as HTMLImageElement;
        const preview = modal.querySelector('#audiobook-edit-preview') as HTMLElement;
        if (img && preview) {
            const src = localUrl(imagePath);
            img.src = src;
            img.style.display = '';
            const placeholder = preview.querySelector('.fa-book-open') as HTMLElement;
            if (placeholder) placeholder.style.display = 'none';
        }
    }

    // Close
    document.getElementById('audiobook-edit-close')?.addEventListener('click', () => {
        (document.getElementById('audiobook-edit-modal') as HTMLElement).style.display = 'none';
    });
    document.getElementById('audiobook-edit-cancel')?.addEventListener('click', () => {
        (document.getElementById('audiobook-edit-modal') as HTMLElement).style.display = 'none';
    });
    const editModalEl = document.getElementById('audiobook-edit-modal');
    if (editModalEl) {
        let clickedOut = false;
        editModalEl.addEventListener('mousedown', function(e) { if (e.target === editModalEl) clickedOut = true; });
        editModalEl.addEventListener('mouseup', function(e) {
            if (e.target === editModalEl && clickedOut) { (editModalEl as HTMLElement).style.display = 'none'; }
            clickedOut = false;
        });
    }

    // Wikipedia Search for Description
    document.getElementById('audiobook-edit-wiki-btn')?.addEventListener('click', async () => {
        const searchInput = document.getElementById('audiobook-edit-wiki-search') as HTMLInputElement;
        const resultsDiv = document.getElementById('audiobook-edit-wiki-results') as HTMLElement;
        if (!searchInput || !resultsDiv) return;
        const query = searchInput.value.trim();
        if (!query) return;

        resultsDiv.style.display = 'block';
        resultsDiv.innerHTML = '<div style="color:var(--text-muted); padding:8px;">Searching...</div>';

        try {
            const raw: any = bridge.wikipediaSearch(query);
            const json = raw && typeof raw.then === 'function' ? await raw : raw;
            const data = JSON.parse(json || '[]');
            if (!data || data.length < 2 || !data[1].length) {
                resultsDiv.innerHTML = '<div style="color:var(--text-muted); padding:8px;">No results found</div>';
                return;
            }
            const [_, titles, snippets, urls] = data as [string, string[], string[], string[]];
            resultsDiv.innerHTML = titles.map((title: string, i: number) => `
                <div class="wiki-result-item" data-url="${encodeURI(urls[i])}" data-title="${title.replace(/"/g, '&quot;')}" style="padding:8px 10px; border-radius:4px; cursor:pointer; margin-bottom:2px;"
                     onmouseenter="this.style.background='var(--bg-panel-hover)'" onmouseleave="this.style.background='transparent'">
                    <div style="font-size: calc(13px + var(--font-offset)); font-weight:600; color:var(--accent);">${title}</div>
                    <div style="font-size: calc(11px + var(--font-offset)); color:var(--text-muted); margin-top:2px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${snippets[i] || ''}</div>
                </div>
            `).join('');
            wireWikiResults();
        } catch (_) {
            resultsDiv.innerHTML = '<div style="color:var(--text-muted); padding:8px;">Search failed</div>';
        }
    });

    function wireWikiResults() {
        const resultsDiv = document.getElementById('audiobook-edit-wiki-results');
        if (!resultsDiv) return;
        resultsDiv.querySelectorAll('.wiki-result-item').forEach(item => {
            item.addEventListener('click', async () => {
                const title = item.getAttribute('data-title');
                if (!title) return;
                resultsDiv.innerHTML = '<div style="color:var(--text-muted); padding:8px;">Loading...</div>';
                try {
                    const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`;
                    const resp = await fetch(url);
                    if (!resp.ok) throw new Error('Not found');
                    const pageData = await resp.json();
                    const extract = pageData.extract || '';
                    const descTextarea = document.getElementById('audiobook-edit-description') as HTMLTextAreaElement;
                    if (descTextarea) descTextarea.value = extract;
                    resultsDiv.innerHTML = `<div style="font-size: calc(12px + var(--font-offset)); color:var(--accent); padding:8px;">✓ Description loaded from "${title}"</div>`;
                } catch (_) {
                    resultsDiv.innerHTML = '<div style="color:var(--text-muted); padding:8px;">Failed to load description</div>';
                }
            });
        });
    }

    // Helper: pick a cover from a URL - download to audiobook folder, then preview
    async function pickCoverFromUrl(url: string) {
        if (!url) return;
        let localPath = '';
        if (book.folder_path) {
            const result: any = bridge.downloadAudiobookCoverFromUrl(book.id, url);
            const resolved = result && typeof result.then === 'function' ? await result : result;
            if (resolved && typeof resolved === 'string') localPath = resolved;
        }
        const finalPath = localPath || decodeURI(url);
        updateEditPreview(finalPath);
        _editImagePath = finalPath;
    }

    document.getElementById('audiobook-edit-search-img')?.addEventListener('click', async () => {
        const searchModal = document.getElementById('cover-search-modal') as HTMLElement;
        const searchInput = document.getElementById('cover-search-input') as HTMLInputElement;
        const resultsGrid = document.getElementById('cover-search-results');
        if (!searchModal || !searchInput || !resultsGrid) return;

        searchModal.style.zIndex = '600';
        searchModal.style.display = 'flex';
        const query = `${book.title} ${book.author} book cover`;
        searchInput.value = query;

        resultsGrid.innerHTML = '<div class="cover-search-loading" style="grid-column:1/-1; padding:20px; text-align:center; color:var(--text-muted);">Searching...</div>';

        try {
            const raw: any = bridge.searchImages(query);
            const json = raw && typeof raw.then === 'function' ? await raw : raw;
            const results = JSON.parse(json || '[]');
            if (!results.length) {
                resultsGrid.innerHTML = '<div style="grid-column:1/-1; padding:20px; text-align:center; color:var(--text-muted);">No results found</div>';
            } else {
                resultsGrid.innerHTML = results.map((r: any) =>
                    `<div class="cover-search-item" data-url="${r.url}"><img src="${r.thumbnail || r.url}" alt=""></div>`
                ).join('');
                setTimeout(() => {
                    resultsGrid.querySelectorAll('.cover-search-item').forEach((item: Element) => {
                        item.addEventListener('click', () => {
                            const url = item.getAttribute('data-url');
                            if (url) pickCoverFromUrl(url);
                            searchModal.style.display = 'none';
                        });
                    });
                }, 100);
            }
        } catch (_) {
            resultsGrid.innerHTML = '<div style="grid-column:1/-1; padding:20px; text-align:center; color:var(--text-muted);">Search failed</div>';
        }
    });

    // Re-search when the search button / Enter key is used
    document.getElementById('cover-search-btn')?.addEventListener('click', () => {
        const input = document.getElementById('cover-search-input') as HTMLInputElement;
        if (input?.value.trim()) {
            const searchResults = document.getElementById('cover-search-results');
            if (searchResults) {
                searchResults.innerHTML = '<div class="cover-search-loading" style="grid-column:1/-1; padding:20px; text-align:center; color:var(--text-muted);">Searching...</div>';
            }
            bridge.searchImages(input.value.trim()).then((raw: any) => {
                const json = raw && typeof raw.then === 'function' ? raw : raw;
                return json;
            }).then((json: string) => {
                const results = JSON.parse(json || '[]');
                if (searchResults) {
                    if (!results.length) {
                        searchResults.innerHTML = '<div style="grid-column:1/-1; padding:20px; text-align:center; color:var(--text-muted);">No results found</div>';
                    } else {
                        searchResults.innerHTML = results.map((r: any) =>
                            `<div class="cover-search-item" data-url="${r.url}"><img src="${r.thumbnail || r.url}" alt=""></div>`
                        ).join('');
                        setTimeout(() => {
                            searchResults.querySelectorAll('.cover-search-item').forEach((item: Element) => {
                                item.addEventListener('click', () => {
                                    const url = item.getAttribute('data-url');
                                    if (url) pickCoverFromUrl(url);
                                    const searchModal = document.getElementById('cover-search-modal');
                                    if (searchModal) searchModal.style.display = 'none';
                                });
                            });
                        }, 100);
                    }
                }
            }).catch(() => {});
        }
    });
    document.getElementById('cover-search-input')?.addEventListener('keydown', (e) => {
        if ((e as KeyboardEvent).key === 'Enter') {
            (document.getElementById('cover-search-btn') as HTMLButtonElement)?.click();
        }
    });

    // Close search modal
    const searchModalEl = document.getElementById('cover-search-modal');
    document.getElementById('cover-search-close')?.addEventListener('click', () => {
        if (searchModalEl) searchModalEl.style.display = 'none';
    });
    if (searchModalEl) {
        let clickedOut = false;
        searchModalEl.addEventListener('mousedown', function(e) { if (e.target === searchModalEl) clickedOut = true; });
        searchModalEl.addEventListener('mouseup', function(e) {
            if (e.target === searchModalEl && clickedOut) { searchModalEl.style.display = 'none'; }
            clickedOut = false;
        });
    }

    // Browse Local
    document.getElementById('audiobook-edit-browse-img')?.addEventListener('click', async () => {
        try {
            const pathVal: any = bridge.pickFolder();
            const path = pathVal && typeof pathVal.then === 'function' ? await pathVal : pathVal;
            if (path) {
                updateEditPreview(path);
                _editImagePath = path;
            }
        } catch (_) {}
    });

    // Download from URL
    document.getElementById('audiobook-edit-download')?.addEventListener('click', async () => {
        const urlInput = document.getElementById('audiobook-edit-url') as HTMLInputElement;
        if (!urlInput || !urlInput.value.trim()) return;
        await pickCoverFromUrl(urlInput.value.trim());
        urlInput.value = '';
    });

    // Write metadata to chapter files with click-to-confirm
    const writeBtn = document.getElementById('audiobook-edit-write');
    if (writeBtn) {
        withDoubleClickConfirm(
            writeBtn,
            '<i class="fas fa-triangle-exclamation"></i> This will overwrite the audio file tags with the current metadata. This cannot be undone.',
            async () => {
                const raw: any = bridge.writeAudiobookMetadata(_editBookId);
                const json = raw && typeof raw.then === 'function' ? await raw : raw;
                const result = JSON.parse(json || '{}');
                const written = result.written || 0;
                const skipped = result.skipped || 0;
                const errors = result.errors || [];
                writeBtn.innerHTML = `<i class="fas fa-check"></i> Written: ${written}`;
                writeBtn.classList.add('btn-success');
                if (errors.length > 0) {
                    console.log('[aria-player] [audiobooks] write errors:', errors);
                }
                setTimeout(() => {
                    writeBtn.classList.remove('btn-success');
                    writeBtn.innerHTML = '<i class="fas fa-pen-to-square"></i> Write';
                }, 3000);
            },
        );
    }
}

export async function showBookDetail(bookId: number): Promise<void> {
    _currentBookId = bookId;
    _subView = 'book';
    const section = document.getElementById('section-audiobooks');
    if (section) await renderBookDetail(section);
}

export function refreshAudiobooks() {
    _books = [];
    const section = document.getElementById('section-audiobooks');
    if (section && _subView === 'grid') {
        loadAndRender(section);
    }
}

// Expose for cross-module refresh
(window as any).__refreshAudiobooks = refreshAudiobooks;

// ── Book Selector (Book Details Page) ──

let _detailDropdownEl: HTMLElement | null = null;
let _detailDropdownVisible = false;

function showBookDropdownDetail(
    anchor: HTMLElement,
    book: any,
    bookFiles: { path: string; name: string }[],
    currentIndex: number,
    onSelect: (idx: number) => void
): void {
    hideBookDropdownDetail();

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
            hideBookDropdownDetail();
        });

        dropdown.appendChild(item);
    }

    const rect = anchor.getBoundingClientRect();
    dropdown.style.cssText = `position:fixed; left:${rect.left}px; bottom:${window.innerHeight - rect.top + 4}px; background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; padding:4px 0; z-index:10; min-width:160px; max-height:300px; overflow-y:auto; box-shadow:0 4px 12px rgba(0,0,0,0.3);`;
    document.body.appendChild(dropdown);
    _detailDropdownEl = dropdown;
    _detailDropdownVisible = true;

    import('../ui/scrollbar.js').then(m => m.applyScrollbar(dropdown));

    let _mouseDownOutside = false;
    const closeHandler = (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        if (dropdown.contains(target)) return;
        if (e.type === 'mousedown') _mouseDownOutside = true;
        else if (e.type === 'click' && _mouseDownOutside) {
            _mouseDownOutside = false;
            if (_detailDropdownVisible) hideBookDropdownDetail();
            document.removeEventListener('mousedown', closeHandler);
            document.removeEventListener('click', closeHandler);
        }
    };
    setTimeout(() => {
        document.addEventListener('mousedown', closeHandler);
        document.addEventListener('click', closeHandler);
    }, 0);
}

function hideBookDropdownDetail(): void {
    if (_detailDropdownEl) {
        _detailDropdownEl.style.display = 'none';
        _detailDropdownEl.remove();
        _detailDropdownEl = null;
    }
    _detailDropdownVisible = false;
}

function _saveBookFiles(book: any, bookFiles: { path: string; name: string }[]): void {
    const state = readerState(book.id);
    state.files = bookFiles;
    // Sync the current book path if the previously selected file was removed.
    if (!bookFiles.some(f => f.path === state.current_path)) {
        state.current_path = bookFiles.length > 0 ? bookFiles[0].path : '';
    }
    saveReaderState(book.id, state);
    _refreshDetailBookDropdown(book);
}

function _refreshDetailBookDropdown(book: any): void {
    const abBookNameEl = document.getElementById('ab-book-name');
    if (!abBookNameEl) return;
    const state = readerState(book.id);
    const bookFiles = state.files as { path: string; name: string }[];
    const currentPath = state.current_path as string;
    let currentIdx = bookFiles.findIndex(f => f.path === currentPath);
    if (currentIdx < 0) currentIdx = 0;
    if (bookFiles.length > 0 && currentIdx >= 0 && currentIdx < bookFiles.length) {
        abBookNameEl.textContent = bookFiles[currentIdx].name;
    } else {
        abBookNameEl.textContent = 'Select book file';
    }
}

function openBookFilesModalDetail(book: any): void {
    const modal = document.getElementById('book-files-modal') as HTMLElement;
    if (!modal) return;

    const listEl = document.getElementById('book-files-list');
    if (!listEl) return;

    const initialState = readerState(book.id);
    let bookFiles = initialState.files as { path: string; name: string }[];
    const wasDetected2 = initialState.files_detected === true;
    if (bookFiles.length === 0 && !wasDetected2 && book.folder_path) {
        bridge.listBookFiles(book.folder_path).then((detected: { path: string; name: string }[]) => {
            if (detected.length > 0) {
                bookFiles = detected;
                _saveBookFiles(book, bookFiles);
            }
            const state = readerState(book.id);
            state.files_detected = true;
            saveReaderState(book.id, state);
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
            _saveBookFiles(book, bookFiles);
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
        _saveBookFiles(book, bookFiles);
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
            _saveBookFiles(book, bookFiles);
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
                _saveBookFiles(book, bookFiles);
                renderBookFilesListModal(container, bookFiles, book);
            }
        });

        container.appendChild(row);
    });
}
