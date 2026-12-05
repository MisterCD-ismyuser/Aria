// ── Favorites Page ──
// Shows only liked songs (rating === 2) in a tracks-like layout.

import * as bridge from './bridge.js';
import * as config from './config.js';
import { clearQueue, addToQueue, startPlaying } from './src/player/queue.js';
import { showContextMenu } from './src/ui/context-menu.js';
import { buildContextMenuItems } from './src/ui/album-detail.js';
import { showPlaylistSpinner } from './src/player/controls/library-mini.ts';
import { getVisibleColumns, renderHeaderHTML, renderRowCellsHTML, getColumnDef, getColumnEntries, setColumnVisible, saveColumnEntries } from './src/ui/tracks-columns.ts';
import { applyScrollbar } from './src/ui/scrollbar.js';
import { playNow, mkQueueItem, playItem } from './src/player/queue-actions.ts';
import { localUrl } from './src/ui/shared.js';

let _initialized = false;
let _resizeTimer = null;
let _allSongs = [];
let _filtered = [];
let _searchQuery = '';
let _sortKey = 'title';
let _sortDir = 'asc';
let _viewMode = 'detailed';
let _selectedIds = new Set();

// ── Init ──

export function initFavorites() {
    if (_initialized) return;
    _viewMode = config.get('favorites_view_mode', 'detailed');
    setupViewToggles();
    setupColumnEditor();
    setupHeaderDrag();
    initSearch();
    setupShuffleButton();
    if (bridge.isReady()) loadFavorites();
    else document.addEventListener('bridge-ready', loadFavorites, { once: true });
    document.addEventListener('library-songs-changed', () => {
        _allSongs = [];
        loadFavorites();
    });
    window.addEventListener('resize', () => {
        if (!_initialized) return;
        const section = document.getElementById('section-favorites');
        if (!section || section.style.display === 'none') return;
        if (_resizeTimer) clearTimeout(_resizeTimer);
        _resizeTimer = setTimeout(() => {
            _resizeTimer = null;
            _filtered = [];
            render();
        }, 160);
    });
    document.addEventListener('card-size-changed', () => {
        if (!_initialized) return;
        const section = document.getElementById('section-favorites');
        if (!section || section.style.display === 'none') return;
        _filtered = [];
        render();
    });
    _initialized = true;
}

export function refreshFavorites() {
    if (!_initialized) return;
    _allSongs = [];
    _filtered = [];
    loadFavorites();
}

// ── Data Loading ──

async function loadFavorites() {
    if (!bridge.isReady()) return;
    const result = bridge.getLibrary();
    const json = (result && typeof result.then === 'function') ? await result : result;
    try {
        const all = JSON.parse(json || '[]');
        _allSongs = all.filter(s => s.rating === 2);
    } catch (_) {
        _allSongs = [];
    }
    _filtered = [];
    render();
}

// ── Filtering & Sorting ──

function getFilteredSorted() {
    let filtered = _allSongs;

    if (_searchQuery) {
        const q = _searchQuery.toLowerCase();
        filtered = filtered.filter(s =>
            (s.title  || '').toLowerCase().includes(q) ||
            (s.artist || '').toLowerCase().includes(q) ||
            (s.album  || '').toLowerCase().includes(q)
        );
    }

    filtered = [...filtered].sort((a, b) => {
        let av = a[_sortKey], bv = b[_sortKey];
        if (typeof av === 'string') av = av.toLowerCase();
        if (typeof bv === 'string') bv = bv.toLowerCase();
        if (av == null) av = 0;
        if (bv == null) bv = 0;
        if (av < bv) return _sortDir === 'asc' ? -1 : 1;
        if (av > bv) return _sortDir === 'asc' ? 1 : -1;
        return 0;
    });

    return filtered;
}

// ── Sorting ──

let _colWidths = {};
const _dragFlags = new WeakMap();

function buildHeader() {
    const headerRow = document.getElementById('fav-header-row');
    if (!headerRow) return;
    document.querySelectorAll('#section-favorites .th-resize-handle').forEach(h => h.remove());
    headerRow.innerHTML = renderHeaderHTML();
    applySortIndicator(headerRow);
    bindHeaderClicks(headerRow);
    setupColumnResize(headerRow);
}

function applySortIndicator(headerRow) {
    headerRow.querySelectorAll('th').forEach(h => {
        h.classList.remove('sorted-asc', 'sorted-desc');
    });
    const sortedTh = headerRow.querySelector(`th[data-col="${_sortKey}"]`);
    if (sortedTh) sortedTh.classList.add(_sortDir === 'asc' ? 'sorted-asc' : 'sorted-desc');
}

function bindHeaderClicks(headerRow) {
    headerRow.querySelectorAll('th[data-col]').forEach(th => {
        th.style.cursor = th.dataset.sort ? 'pointer' : 'default';
        th.addEventListener('click', () => {
            if (_dragFlags.get(th)) { _dragFlags.set(th, false); return; }
            const key = th.dataset.sort;
            if (!key) return;
            if (_sortKey === key) {
                _sortDir = _sortDir === 'asc' ? 'desc' : 'asc';
            } else {
                _sortKey = key;
                _sortDir = 'asc';
            }
            _filtered = [];
            render();
        });
    });
}

function setupColumnResize(headerRow) {
    if (!headerRow) return;
    const allThs = headerRow.querySelectorAll('th');
    allThs.forEach((th, i) => {
        if (i === 0) return;
        const handle = document.createElement('div');
        handle.className = 'th-resize-handle';
        th.appendChild(handle);

        let startX = 0, startWidth = 0, nextStartWidth = 0;
        let dragging = false;
        let bodyCells = [], nextBodyCells = [];
        const nextTh = allThs[i + 1];

        function onMove(e) {
            if (!dragging) return;
            const delta = e.clientX - startX;
            const newWidth = Math.max(30, startWidth + delta);
            const newNextWidth = nextTh ? Math.max(30, nextStartWidth - delta) : 0;
            const setCol = (el, w) => { el.style.width = w + 'px'; el.style.minWidth = w + 'px'; };
            setCol(th, newWidth);
            if (nextTh) setCol(nextTh, newNextWidth);
            bodyCells.forEach(td => { if (td) setCol(td, newWidth); });
            nextBodyCells.forEach(td => { if (td) setCol(td, newNextWidth); });
            _colWidths[th.dataset.col || 'title'] = newWidth;
        }

        function onUp() {
            if (!dragging) return;
            dragging = false;
            handle.classList.remove('active');
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            document.removeEventListener('mousemove', onMove);
            _dragFlags.set(th, true);
            config.set('fav_col_widths', _colWidths);
        }

        handle.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            startX = e.clientX;
            startWidth = th.offsetWidth;
            nextStartWidth = nextTh ? nextTh.offsetWidth : 0;
            const rows = document.querySelectorAll('#fav-tbody tr');
            bodyCells = Array.from(rows).map(tr => { const tds = tr.querySelectorAll('td'); return i < tds.length ? tds[i] : null; });
            nextBodyCells = Array.from(rows).map(tr => { const tds = tr.querySelectorAll('td'); return (i + 1) < tds.length ? tds[i + 1] : null; });
            dragging = true;
            handle.classList.add('active');
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });
    });

    _colWidths = config.get('fav_col_widths', {});
    for (const [key, width] of Object.entries(_colWidths)) {
        const th = headerRow.querySelector(`th[data-col="${key}"]`);
        if (th) { th.style.width = width + 'px'; th.style.minWidth = width + 'px'; }
    }
}

// ── Search ──

function initSearch() {
    const input = document.getElementById('fav-search');
    if (!input) return;
    let timer = null;
    input.addEventListener('input', () => {
        _searchQuery = input.value;
        clearTimeout(timer);
        timer = setTimeout(() => {
            _filtered = [];
            render();
        }, 120);
    });
}

// ── Shuffle ──

function setupShuffleButton() {
    const btn = document.getElementById('fav-shuffle-btn');
    if (!btn) return;
    btn.addEventListener('click', () => shuffleAll());
}

async function shuffleAll() {
    showPlaylistSpinner();
    const result = bridge.getLibrary();
    const json = (result && typeof result.then === 'function') ? await result : result;
    let songs = [];
    try { songs = JSON.parse(json || '[]').filter(s => s.rating === 2); } catch (_) {}

    if (songs.length === 0) return;

    // Fisher-Yates shuffle
    for (let i = songs.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [songs[i], songs[j]] = [songs[j], songs[i]];
    }

    clearQueue();
    for (const s of songs) {
        addToQueue(mkQueueItem(s));
    }
    const first = startPlaying();
    if (first) {
        playItem(first);
    }
}

// ── View Toggle ──

function setupViewToggles() {
    const compactBtn = document.getElementById('fav-view-compact');
    const detailedBtn = document.getElementById('fav-view-detailed');
    if (!compactBtn || !detailedBtn) return;

    compactBtn.classList.toggle('active', _viewMode === 'compact');
    detailedBtn.classList.toggle('active', _viewMode === 'detailed');

    compactBtn.addEventListener('click', () => {
        _viewMode = 'compact';
        config.set('favorites_view_mode', 'compact');
        compactBtn.classList.add('active');
        detailedBtn.classList.remove('active');
        _filtered = [];
        render();
    });
    detailedBtn.addEventListener('click', () => {
        _viewMode = 'detailed';
        config.set('favorites_view_mode', 'detailed');
        detailedBtn.classList.add('active');
        compactBtn.classList.remove('active');
        _filtered = [];
        render();
    });
}

// ── Column Editor (gear icon panel) ──

let _columnPanelOpen = false;
let _draggingChipKey = null;

function setupColumnEditor() {
    const gearBtn = document.getElementById('fav-view-columns');
    const panel = document.getElementById('fav-columns-panel');
    const chipsContainer = document.getElementById('fav-columns-chips');
    if (!gearBtn || !panel || !chipsContainer) return;

    gearBtn.addEventListener('click', () => {
        _columnPanelOpen = !_columnPanelOpen;
        gearBtn.classList.toggle('active', _columnPanelOpen);
        if (_columnPanelOpen) {
            panel.style.display = 'block';
            renderColumnChips();
        } else {
            panel.style.display = 'none';
        }
    });

    document.addEventListener('tracks-columns-changed', () => {
        if (_columnPanelOpen) renderColumnChips();
    });
}

function renderColumnChips() {
    const chipsContainer = document.getElementById('fav-columns-chips');
    if (!chipsContainer) return;

    const entries = getColumnEntries();
    const hidden = entries.filter(e => !e.visible);

    chipsContainer.innerHTML = '';
    if (hidden.length === 0) {
        chipsContainer.innerHTML = '<span style="font-size: calc(11px + var(--font-offset)); color:var(--text-muted);">All columns are visible</span>';
        return;
    }

    for (const entry of hidden) {
        const def = getColumnDef(entry.key);
        if (!def) continue;
        const chip = document.createElement('div');
        chip.className = 'column-chip';
        chip.dataset.key = entry.key;
        chip.draggable = true;
        chip.innerHTML = `<i class="fas fa-grip-vertical" style="color:var(--text-muted); font-size:calc(10px + var(--font-offset));"></i> ${def.label}`;

        chip.addEventListener('dragstart', (e) => {
            _draggingChipKey = entry.key;
            chip.classList.add('dragging');
            e.dataTransfer.effectAllowed = 'copy';
            e.dataTransfer.setData('text/plain', entry.key);
        });
        chip.addEventListener('dragend', () => {
            chip.classList.remove('dragging');
            _draggingChipKey = null;
            clearFavHeaderDropIndicators();
        });

        chipsContainer.appendChild(chip);
    }

    chipsContainer.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
    });
    chipsContainer.addEventListener('drop', (e) => {
        e.preventDefault();
        const key = e.dataTransfer.getData('text/plain');
        if (key && key !== 'title' && key !== 'cover_art_path') {
            setColumnVisible(key, false);
        }
        clearFavHeaderDropIndicators();
    });
}

function clearFavHeaderDropIndicators() {
    document.querySelectorAll('#section-favorites .tracks-sticky-header th').forEach(th => {
        th.classList.remove('drag-over-left', 'drag-over-right');
    });
}

function setupHeaderDrag() {
    const headerRow = document.getElementById('fav-header-row');
    if (!headerRow) return;
    let _headerDragKey = null;

    headerRow.addEventListener('dragstart', (e) => {
        const th = e.target.closest('th[data-col]');
        if (!th) return;
        const colKey = th.dataset.col;
        if (!colKey || colKey === 'title' || colKey === 'cover_art_path') { e.preventDefault(); return; }
        _headerDragKey = colKey;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', colKey);
        th.classList.add('dragging');
    });

    headerRow.addEventListener('dragend', (e) => {
        const th = e.target.closest('th');
        if (th) th.classList.remove('dragging');
        _headerDragKey = null;
        clearFavHeaderDropIndicators();
    });

    headerRow.addEventListener('dragover', (e) => {
        const th = e.target.closest('th[data-col]');
        if (!th || !_headerDragKey || _headerDragKey === th.dataset.col) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const rect = th.getBoundingClientRect();
        const midX = rect.left + rect.width / 2;
        clearFavHeaderDropIndicators();
        if (e.clientX < midX) {
            th.classList.add('drag-over-left');
        } else {
            th.classList.add('drag-over-right');
        }
    });

    headerRow.addEventListener('dragleave', (e) => {
        const th = e.target.closest('th');
        if (th) th.classList.remove('drag-over-left', 'drag-over-right');
    });

    headerRow.addEventListener('drop', (e) => {
        e.preventDefault();
        clearFavHeaderDropIndicators();
        const th = e.target.closest('th[data-col]');
        if (!th) return;
        const dragKey = _headerDragKey || e.dataTransfer.getData('text/plain');
        if (!dragKey || dragKey === th.dataset.col) return;

        const visibleKeys = getVisibleColumns();
        const fromIdx = visibleKeys.indexOf(dragKey);
        const colKey = th.dataset.col;
        const toIdx = visibleKeys.indexOf(colKey);
        if (toIdx < 0) return;

        const rect = th.getBoundingClientRect();
        const midX = rect.left + rect.width / 2;
        const insertAfter = e.clientX >= midX;

        if (fromIdx < 0) {
            setColumnVisible(dragKey, true);
        } else {
            const newOrder = visibleKeys.filter(k => k !== 'title' && k !== 'cover_art_path');
            const from = newOrder.indexOf(dragKey);
            const to = newOrder.indexOf(colKey);
            if (from < 0 || to < 0) return;
            const [moved] = newOrder.splice(from, 1);
            const insertAt = insertAfter ? (from < to ? to : to + 1) : (from < to ? to - 1 : to);
            newOrder.splice(Math.max(0, insertAt), 0, moved);
            const entries = newOrder.map(k => ({ key: k, visible: true }));
            const allToggleable = getColumnEntries().map(e => e.key);
            for (const k of allToggleable) {
                if (!newOrder.includes(k)) entries.push({ key: k, visible: false });
            }
            saveColumnEntries(entries);
        }
    });
}

// ── Rendering ──

function render() {
    _filtered = getFilteredSorted();

    const countEl = document.getElementById('fav-count');
    if (countEl) countEl.textContent = `${_filtered.length} liked song${_filtered.length !== 1 ? 's' : ''}`;

    const emptyEl = document.getElementById('fav-empty');
    const wrapper = document.querySelector('#section-favorites .tracks-table-wrapper');
    const grid = document.getElementById('fav-card-grid');

    if (_filtered.length === 0) {
        if (emptyEl) emptyEl.style.display = 'flex';
        if (wrapper) wrapper.style.display = 'none';
        if (grid) grid.style.display = 'none';
        return;
    }
    if (emptyEl) emptyEl.style.display = 'none';

    if (_viewMode === 'compact') {
        renderCompact();
    } else {
        renderDetailed();
    }
}

function renderCompact() {
    buildHeader();

    const tbody = document.getElementById('fav-tbody');
    if (!tbody) return;

    const wrapper = document.querySelector('#section-favorites .tracks-table-wrapper');
    if (wrapper) wrapper.style.display = '';

    const headerRow = document.getElementById('fav-header-row');
    if (headerRow && headerRow.parentElement) headerRow.parentElement.style.display = '';

    const grid = document.getElementById('fav-card-grid');
    if (grid) grid.style.display = 'none';

    const filtered = _filtered;
    tbody.innerHTML = '';

    // ── Virtual scrolling ──
    const ROW_HEIGHT = 42;
    const OVERSCAN = 20;
    const scrollContainer = document.querySelector('#library-content') || document.querySelector('#section-favorites .tracks-table-wrapper');
    if (!scrollContainer) return;

    const savedWidths = config.get('fav_col_widths', _colWidths);

    // Spacer rows
    let topSpacer = tbody.querySelector('#fvscroll-top');
    let bottomSpacer = tbody.querySelector('#fvscroll-bottom');
    if (!topSpacer) {
        topSpacer = document.createElement('tr');
        topSpacer.id = 'fvscroll-top';
        const cols = getVisibleColumns();
        for (const key of cols) {
            const def = getColumnDef(key);
            const td = document.createElement('td');
            td.style.padding = '0';
            td.style.border = 'none';
            td.style.height = '0';
            td.style.lineHeight = '0';
            td.style.fontSize = '0';
            const w = savedWidths[key] || def.width;
            if (w) { td.style.width = w + 'px'; td.style.minWidth = w + 'px'; }
            topSpacer.appendChild(td);
        }
        tbody.appendChild(topSpacer);
    }
    if (!bottomSpacer) {
        bottomSpacer = document.createElement('tr');
        bottomSpacer.id = 'fvscroll-bottom';
        const cols = getVisibleColumns();
        for (const key of cols) {
            const def = getColumnDef(key);
            const td = document.createElement('td');
            td.style.padding = '0';
            td.style.border = 'none';
            td.style.height = '0';
            td.style.lineHeight = '0';
            td.style.fontSize = '0';
            const w = savedWidths[key] || def.width;
            if (w) { td.style.width = w + 'px'; td.style.minWidth = w + 'px'; }
            bottomSpacer.appendChild(td);
        }
        tbody.appendChild(bottomSpacer);
    }

    function paintVisibleRows() {
        const scrollTop = scrollContainer.scrollTop;
        const viewportH = scrollContainer.clientHeight;
        const total = filtered.length;
        const minRows = Math.max(30, Math.ceil(viewportH / ROW_HEIGHT) + OVERSCAN);
        const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
        const endIdx = Math.min(total, startIdx + minRows);

        Array.from(tbody.querySelectorAll('tr[data-id]')).forEach(r => r.remove());

        topSpacer.style.height = (startIdx * ROW_HEIGHT) + 'px';
        bottomSpacer.style.height = ((total - endIdx) * ROW_HEIGHT) + 'px';

        const frag = document.createDocumentFragment();
        for (let i = startIdx; i < endIdx; i++) {
            const song = filtered[i];
            const tr = document.createElement('tr');
            tr.dataset.id = String(song.id || 0);
            tr.innerHTML = renderRowCellsHTML(song, _sortKey, i);
            tr.draggable = true;

            tr.addEventListener('dragstart', (e) => {
                e.dataTransfer.effectAllowed = 'copy';
                let dragData;
                if (_selectedIds.size > 1 && _selectedIds.has(song.id || 0)) {
                    const selected = filtered.filter(s => _selectedIds.has(s.id));
                    dragData = JSON.stringify({ songs: selected.map(s => ({
                        id: s.id || 0, file_path: s.file_path, title: s.title || '',
                        artist: s.artist || '', album: s.album || '', cover_art_path: s.cover_art_path || '',
                        duration_ms: s.duration_ms || 0,
                    }))});
                } else {
                    dragData = JSON.stringify({
                        id: song.id || 0, file_path: song.file_path,
                        title: song.title || '', artist: song.artist || '',
                        album: song.album || '', cover_art_path: song.cover_art_path || '',
                    });
                }
                e.dataTransfer.setData('application/aria-song', dragData);
                e.dataTransfer.setData('text/plain', dragData);
                window.__lastDragData = dragData;
            });

            tr.addEventListener('click', (e) => {
                if (e.target.closest('.heart-icon') || e.target.closest('.tracks-play-btn') || e.target.closest('.track-link')) return;
                if (e.ctrlKey || e.metaKey) {
                    if (_selectedIds.has(song.id)) _selectedIds.delete(song.id);
                    else _selectedIds.add(song.id);
                    tr.classList.toggle('selected', _selectedIds.has(song.id));
                } else if (e.shiftKey && _lastSelectedId != null) {
                    const ids = filtered.map(s => s.id);
                    const start = ids.indexOf(_lastSelectedId);
                    const end = ids.indexOf(song.id);
                    if (start >= 0 && end >= 0) {
                        const [lo, hi] = start < end ? [start, end] : [end, start];
                        for (let j = lo; j <= hi; j++) _selectedIds.add(ids[j]);
                    }
                    refreshSelectionVisuals();
                } else {
                    _selectedIds.clear();
                    _selectedIds.add(song.id);
                    refreshSelectionVisuals();
                }
                _lastSelectedId = song.id;
            });

            tr.addEventListener('dblclick', () => {
                if (!song.file_path) return;
                playSong(song);
            });

            const playBtn = tr.querySelector('.tracks-play-btn');
            if (playBtn) {
                playBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (!song.file_path) return;
                    playSong(song);
                });
            }

            tr.querySelectorAll('.heart-icon').forEach(heart => {
                heart.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const rating = parseInt(heart.dataset.rating || '0', 10);
                    if (!song.id) return;
                    const newRating = song.rating === rating ? 0 : rating;
                    bridge.setSongRating(song.id, newRating);
                    song.rating = newRating;
                    const match = _allSongs.find(s => s.id === song.id);
                    if (match) match.rating = newRating;
                    document.dispatchEvent(new Event('library-songs-changed'));
                    if (newRating !== 2) {
                        _allSongs = _allSongs.filter(s => s.rating === 2);
                        tr.remove();
                        const countEl = document.getElementById('fav-count');
                        if (countEl) countEl.textContent = `${_allSongs.length} liked song${_allSongs.length !== 1 ? 's' : ''}`;
                    } else {
                        const heartIcons = tr.querySelectorAll('.heart-icon');
                        heartIcons.forEach(h => {
                            h.classList.toggle('active', parseInt(h.dataset.rating || '0') === newRating);
                        });
                    }
                });
            });

            tr.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                showContextMenu(buildContextMenuItems(song), e.clientX, e.clientY);
            });

            frag.appendChild(tr);
        }
        tbody.insertBefore(frag, bottomSpacer);

        // Apply saved column widths to body cells
        const ths = document.querySelectorAll('#fav-header-row th');
        Array.from(tbody.querySelectorAll('tr[data-id]')).forEach(tr => {
            const tds = tr.querySelectorAll('td');
            ths.forEach((th, idx) => {
                const w = savedWidths[th.dataset.col] || _colWidths[th.dataset.col];
                if (w && idx < tds.length) {
                    tds[idx].style.width = w + 'px';
                    tds[idx].style.minWidth = w + 'px';
                }
            });
        });
    }

    scrollContainer.addEventListener('scroll', paintVisibleRows, { passive: true });
    paintVisibleRows();

    // Delegated track-link click handler
    tbody.addEventListener('click', (e) => {
        const link = e.target.closest('.track-link');
        if (!link) return;
        e.stopPropagation();
        const artist = link.dataset.artist;
        const album = link.dataset.album;
        if (album) {
            window._pendingAlbumSelect = { artist, album };
            window.location.hash = '/albums';
        } else if (artist) {
            window.location.hash = '/artists';
            setTimeout(() => window.__selectArtist?.(artist), 100);
        }
    });
}

let _lastSelectedId = null;

function refreshSelectionVisuals() {
    document.querySelectorAll('#fav-tbody tr').forEach(tr => {
        const id = parseInt(tr.dataset.id || '0', 10);
        tr.classList.toggle('selected', _selectedIds.has(id));
    });
}

function renderDetailed() {
    buildHeader();

    const wrapper = document.querySelector('#section-favorites .tracks-table-wrapper');
    if (wrapper) wrapper.style.display = 'none';

    const headerRow = document.getElementById('fav-header-row');
    if (headerRow && headerRow.parentElement) headerRow.parentElement.style.display = '';

    let grid = document.getElementById('fav-card-grid');
    if (!grid) {
        grid = document.createElement('div');
        grid.id = 'fav-card-grid';
        grid.className = 'track-card-grid';
        const section = document.getElementById('section-favorites');
        if (section) section.appendChild(grid);
    }
    grid.style.display = 'grid';
    grid.innerHTML = '';

    const frag = document.createDocumentFragment();
    for (const song of _filtered) {
        frag.appendChild(buildFavCard(song));
    }
    grid.appendChild(frag);

    // Delegated track-link clicks on card grid
    grid.addEventListener('click', (e) => {
        const link = e.target.closest('.track-link');
        if (!link) return;
        e.stopPropagation();
        const artist = link.dataset.artist;
        const album = link.dataset.album;
        if (album) {
            window._pendingAlbumSelect = { artist, album };
            window.location.hash = '/albums';
        } else if (artist) {
            window.location.hash = '/artists';
            setTimeout(() => window.__selectArtist?.(artist), 100);
        }
    });
}

function buildFavCard(song) {
    const coverSrc = song.cover_art_path && song.cover_art_path !== 'not-found'
        ? localUrl(song.cover_art_path)
        : '';
    const genre = song.genre || '';
    const year = song.year || '';
    const bpm = song.bpm ? Math.round(song.bpm) + ' BPM' : '';
    const key = song.key_signature || song.key || '';
    const dur = formatDuration(song.duration_ms || 0);
    const album = song.album || '';
    const artistAlbum = [song.artist || '', album].filter(Boolean).join(' - ');
    const yearTags = [year, genre, bpm, key].filter(Boolean).join(' · ');
    const heartClass = song.rating === 2 ? 'active' : '';
    const brokenClass = song.rating === 1 ? 'active' : '';

    const card = document.createElement('div');
    card.className = 'track-card';
    card.dataset.id = song.id;
    card.innerHTML = `
        <div class="tc-cover">
            ${coverSrc ? `<img src="${coverSrc}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><i class="album-icon" style="display:none;"></i>` : `<i class="album-icon"></i>`}
            <div class="play-overlay"><i class="fas fa-play" style="margin-left:2px;"></i></div>
        </div>
        <div class="tc-info">
            <div class="tc-title-row">
                <span class="tc-row-left tc-title">${escHtml(song.title || 'Unknown')}</span>
                <span class="tc-row-right tc-hearts">
                    <span class="heart-icon ${heartClass}" data-rating="2" title="Like"><i class="fas fa-heart"></i></span>
                    <span class="heart-icon ${brokenClass}" data-rating="1" title="Dislike"><i class="fas fa-heart-crack"></i></span>
                </span>
            </div>
            ${artistAlbum ? `<div class="tc-artist-row"><span class="tc-row-left"><span class="track-link" data-artist="${escHtml(song.artist || '')}">${escHtml(song.artist || '')}</span>${album ? ` - <span class="track-link" data-album="${escHtml(album)}" data-artist="${escHtml(song.artist || '')}">${escHtml(album)}</span>` : ''}</span></div>` : ''}
            <div class="tc-meta-row">${yearTags ? `<span class="tc-row-left">${escHtml(yearTags)}</span>` : '<span class="tc-row-left"></span>'}<span class="tc-row-right">${dur}</span></div>
        </div>
    `;

    card.addEventListener('dblclick', () => {
        if (!song.file_path) return;
        playSong(song);
    });
    card.querySelector('.play-overlay')?.addEventListener('click', (e) => {
        e.stopPropagation();
        playSong(song);
    });
    card.querySelectorAll('.heart-icon').forEach(heart => {
        heart.addEventListener('click', (e) => {
            e.stopPropagation();
            const rating = parseInt(heart.dataset.rating || '0', 10);
            if (!song.id) return;
            const newRating = song.rating === rating ? 0 : rating;
            bridge.setSongRating(song.id, newRating);
            song.rating = newRating;
            const match = _allSongs.find(s => s.id === song.id);
            if (match) match.rating = newRating;
            document.dispatchEvent(new Event('library-songs-changed'));
            if (newRating !== 2) {
                _allSongs = _allSongs.filter(s => s.rating === 2);
                card.remove();
                const countEl = document.getElementById('fav-count');
                if (countEl) countEl.textContent = `${_allSongs.length} liked song${_allSongs.length !== 1 ? 's' : ''}`;
            } else {
                heart.classList.add('active');
            }
        });
    });
    card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showContextMenu(buildContextMenuItems(song), e.clientX, e.clientY);
    });

    card.draggable = true;
    card.addEventListener('dragstart', (e) => {
        e.dataTransfer.effectAllowed = 'copy';
        let dragData;
        if (_selectedIds.size > 1 && _selectedIds.has(song.id || 0)) {
            const selected = _filtered.filter(s => _selectedIds.has(s.id));
            dragData = JSON.stringify({ songs: selected.map(s => ({
                id: s.id || 0, file_path: s.file_path, title: s.title || '',
                artist: s.artist || '', album: s.album || '', cover_art_path: s.cover_art_path || '',
                duration_ms: s.duration_ms || 0,
            }))});
        } else {
            dragData = JSON.stringify({
                id: song.id || 0, file_path: song.file_path,
                title: song.title || '', artist: song.artist || '',
                album: song.album || '', cover_art_path: song.cover_art_path || '',
            });
        }
        e.dataTransfer.setData('application/aria-song', dragData);
        e.dataTransfer.setData('text/plain', dragData);
        window.__lastDragData = dragData;
    });

    return card;
}

// ── Playback ──

function playSong(song) {
    if (!song.file_path) return;
    playNow([song]);
}

function formatDuration(ms) {
    const totalSec = Math.floor(ms / 1000);
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    return `${min}:${String(sec).padStart(2, '0')}`;
}

function escHtml(s) {
    const div = document.createElement('div');
    div.textContent = s;
    return div.innerHTML;
}
