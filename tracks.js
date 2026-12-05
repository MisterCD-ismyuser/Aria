// ── Tracks Table ──
// Loads songs from the library, renders them in a sortable table,
// and handles search, sorting, and row clicks.
// Supports compact (table + expand) and detailed (card grid) views.

import * as bridge from './bridge.js';
import * as config from './config.js';
import { S } from './state.js';
import { showContextMenu } from './src/ui/context-menu.js';
import { buildContextMenuItems, buildMultiSongContextMenu } from './src/ui/album-detail.js';
import { renderHeaderHTML, renderRowCellsHTML, renderExpandedHTML, getVisibleColumns, getColumnDef, getColumnEntries, setColumnVisible, saveColumnEntries } from './src/ui/tracks-columns.ts';
import { playNow } from './src/player/queue-actions.ts';
import { localUrl } from './src/ui/shared.js';

let _songs = [];
let _loaded = false;

function _perf(label, start) {
    console.log(`[aria-player][TracksPerf] ${label}: ${(performance.now() - start).toFixed(1)}ms`);
}
let _initialized = false;
let _readyForRefresh = false;
let _colWidths = config.get('tracks_col_widths', {});
let _expandedId = null; // track which row's detail strip is open

// ── Multi-select state ──
const _selectedSongIds = new Set();
let _lastClickedId = null;

export function clearTrackSelection() {
    _selectedSongIds.clear();
    _lastClickedId = null;
    document.querySelectorAll('.tracks-table tbody tr.selected, .track-card.selected').forEach(el => el.classList.remove('selected'));
}

function _toggleTrackSelection(songId, multi, range) {
    const allIds = _songs.map(s => s.id);
    if (!multi && !range) {
        _selectedSongIds.clear();
        _selectedSongIds.add(songId);
    } else if (multi) {
        if (_selectedSongIds.has(songId)) _selectedSongIds.delete(songId);
        else _selectedSongIds.add(songId);
    } else if (range && _lastClickedId !== null) {
        const startIdx = allIds.indexOf(_lastClickedId);
        const endIdx = allIds.indexOf(songId);
        if (startIdx >= 0 && endIdx >= 0) {
            const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
            for (let i = lo; i <= hi; i++) _selectedSongIds.add(allIds[i]);
        }
    }
    _lastClickedId = songId;
}

function _getSelectedSongs() {
    return _songs.filter(s => _selectedSongIds.has(s.id));
}

let _viewMode = 'detailed';
let _listenersSetup = false;
let _paintVisibleRows = null;
let _paintDetailedRows = null;
let _detailedScrollTop = 0;
let _gridLinkListener = false;

if (typeof document !== 'undefined') {
    document.addEventListener('library-songs-changed', () => {
        _loaded = false;
        if (_readyForRefresh) loadTracks();
    });
    document.addEventListener('tracks-columns-changed', () => {
        renderTracks();
    });
    // Clear selection on navigation
    window.addEventListener('hashchange', () => {
        if (window.location.hash !== '/tracks' && window.location.hash !== '#/tracks') {
            _searchQuery = '';
            const input = document.getElementById('library-search');
            if (input) input.value = '';
        }
        clearTrackSelection();
    });
}

let _tracksResizeTimer = null;
let _sortKey = 'title';
let _sortDir = 'asc';
let _searchQuery = '';

// ── Sort cache ──
let _sortedFiltered = [];
let _lastSortKey = null;
let _lastSortDir = null;
let _lastSearch  = null;
let _lastHideBroken = null;

function getFilteredSorted() {
    const hideBroken = config.get('hide_broken_heart', false);
    if (
        _sortedFiltered.length > 0 &&
        _lastSortKey     === _sortKey &&
        _lastSortDir     === _sortDir &&
        _lastSearch      === _searchQuery &&
        _lastHideBroken  === hideBroken
    ) {
        return _sortedFiltered;
    }

    const started = performance.now();
    let filtered = _songs;
    if (hideBroken) filtered = filtered.filter(s => s.rating !== 1);
    if (_searchQuery) {
        const q = _searchQuery.toLowerCase();
        filtered = filtered.filter(s =>
            (s.title   || '').toLowerCase().includes(q) ||
            (s.artist  || '').toLowerCase().includes(q) ||
            (s.album   || '').toLowerCase().includes(q) ||
            (s.genre   || '').toLowerCase().includes(q)
        );
    }
    filtered = [...filtered].sort((a, b) => {
        if (_sortKey === 'rating') {
            const priorityAsc = { 2: 0, 1: 1, 0: 2 };
            const priorityDesc = { 1: 0, 2: 1, 0: 2 };
            const priority = _sortDir === 'asc' ? priorityAsc : priorityDesc;
            const pa = priority[a.rating] ?? 2;
            const pb = priority[b.rating] ?? 2;
            return pa - pb;
        }
        let va = a[_sortKey] ?? '';
        let vb = b[_sortKey] ?? '';
        if (typeof va === 'number' && typeof vb === 'number') {
            return _sortDir === 'asc' ? va - vb : vb - va;
        }
        va = String(va).toLowerCase();
        vb = String(vb).toLowerCase();
        return _sortDir === 'asc' ? va.localeCompare(vb) : vb.localeCompare(va);
    });

    _lastSortKey = _sortKey;
    _lastSortDir = _sortDir;
    _lastSearch  = _searchQuery;
    _lastHideBroken = hideBroken;
    _sortedFiltered = filtered;
    _perf(`getFilteredSorted (${filtered.length})`, started);
    return filtered;
}

// ── Load & Render ──

export async function loadTracks() {
    const started = performance.now();
    if (!bridge.isReady()) return;
    if (_loaded) {
        const renderStart = performance.now();
        renderTracks();
        _perf('loadTracks cached render', renderStart);
        _perf('loadTracks cached total', started);
        return;
    }
    const fetchStart = performance.now();
    const result = bridge.getLibrary();
    const json = (result && typeof result.then === 'function') ? await result : result;
    _perf('bridge.getLibrary', fetchStart);
    const parseStart = performance.now();
    try {
        _songs = JSON.parse(json || '[]');
    } catch (e) {
        console.error('[Tracks] Failed to parse library:', e);
        _songs = [];
    }
    _perf(`JSON.parse (${_songs.length} songs)`, parseStart);
    _sortedFiltered = [];
    _loaded = true;
    _readyForRefresh = true;
    const renderStart = performance.now();
    renderTracks();
    _perf(`renderTracks (${_viewMode})`, renderStart);
    _perf('loadTracks total', started);
}

export function renderTracks() {
    const section = document.getElementById('section-tracks');
    if (section && section.style.display === 'none') return;
    const started = performance.now();
    if (_viewMode === 'detailed') {
        renderDetailed();
    } else {
        renderCompact();
    }
    _perf('renderTracks body', started);
    requestAnimationFrame(() => _perf('renderTracks next frame', started));
}

export function pauseTracksView() {
    const scrollContainer = document.querySelector('#library-content');
    if (!scrollContainer) return;
    if (_paintVisibleRows) {
        scrollContainer.removeEventListener('scroll', _paintVisibleRows);
        _paintVisibleRows = null;
    }
    if (_paintDetailedRows) {
        document.getElementById('track-card-grid')?.removeEventListener('scroll', _paintDetailedRows);
        scrollContainer.removeEventListener('scroll', _paintDetailedRows);
        _paintDetailedRows = null;
    }
}

// ── Compact Mode (table + expand) ──

function _buildHeader() {
    const headerRow = document.getElementById('tracks-header-row');
    if (!headerRow) return;
    headerRow.innerHTML = renderHeaderHTML();
    initSorting();
    // Apply saved column widths to header cells
    const widths = config.get('tracks_col_widths', {});
    for (const [key, width] of Object.entries(widths)) {
        const th = headerRow.querySelector(`th[data-col="${key}"]`);
        if (th) { th.style.width = width + 'px'; th.style.minWidth = width + 'px'; }
    }
}

function renderCompact() {
    const started = performance.now();
    const tbody = document.getElementById('tracks-tbody');
    const empty = document.getElementById('tracks-empty');
    const countEl = document.getElementById('library-count');
    const wrapper = document.querySelector('.tracks-table-wrapper');
    const stickyThead = document.querySelector('.tracks-sticky-header thead');
    if (!tbody) return;

    _buildHeader();

    if (_paintDetailedRows) {
        document.getElementById('track-card-grid')?.removeEventListener('scroll', _paintDetailedRows);
        document.querySelector('#library-content')?.removeEventListener('scroll', _paintDetailedRows);
        _paintDetailedRows = null;
    }

    // Ensure table wrapper is visible, card grid hidden
    if (wrapper) { wrapper.style.display = ''; }
    const grid = document.getElementById('track-card-grid');
    if (grid) grid.style.display = 'none';

    const filtered = getFilteredSorted();

    tbody.innerHTML = '';

    if (filtered.length === 0) {
        empty.style.display = 'block';
        if (stickyThead) stickyThead.style.display = 'none';
    } else {
        empty.style.display = 'none';
        if (stickyThead) stickyThead.style.display = '';
    }

    _expandedId = null;

    // Delegate event handlers ONCE on the tbody - no per-row listeners needed
    if (!_listenersSetup) {
    let _rowDragged = false;
    tbody.addEventListener('click', (e) => {
        // Play button on cover in compact mode
        const coverWrap = e.target.closest('.tracks-cover-wrap');
        if (coverWrap) {
            const tr = coverWrap.closest('tr');
            if (tr && tr.dataset.id) {
                const song = _songs.find(s => s.id === parseInt(tr.dataset.id));
                if (song) playNowTrack(song);
            }
            return;
        }
        const link = e.target.closest('.track-link');
        if (link) {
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
            return;
        }
        const tr = e.target.closest('tr');
        if (!tr || !tr.dataset.id) return;
        if (e.target.closest('.heart-icon')) {
            const icon = e.target.closest('.heart-icon');
            const songId = parseInt(tr.dataset.id);
            const song = _songs.find(s => s.id === songId);
            if (song) {
                const rating = parseInt(icon.dataset.rating);
                song.rating = song.rating === rating ? 0 : rating;
                bridge.setSongRating(song.id, song.rating);
                _sortedFiltered = [];
                // Update the row's heart icons in-place
                const heartLike = tr.querySelector('.heart-icon[data-rating="2"]');
                const heartDislike = tr.querySelector('.heart-icon[data-rating="1"]');
                if (heartLike) heartLike.classList.toggle('active', song.rating === 2);
                if (heartDislike) heartDislike.classList.toggle('active', song.rating === 1);
            }
            return;
        }
        const songId = parseInt(tr.dataset.id);
        const multi = e.ctrlKey || e.metaKey;
        const range = e.shiftKey;
        _toggleTrackSelection(songId, multi, range);
        // Update visual state for all visible rows
        document.querySelectorAll('.tracks-table tbody tr').forEach(r => {
            const id = parseInt(r.dataset.id);
            r.classList.toggle('selected', _selectedSongIds.has(id));
        });
        // Expand row on plain click (no multi/range)
        if (!multi && !range) {
            if (_expandedId === songId) { collapseExpanded(); }
            else { collapseExpanded(); expandRow(tr, _songs.find(s => s.id === songId)); }
        }
    });
    tbody.addEventListener('contextmenu', (e) => {
        const tr = e.target.closest('tr');
        if (!tr || !tr.dataset.id) return;
        e.preventDefault();
        const songId = parseInt(tr.dataset.id);
        const song = _songs.find(s => s.id === songId);
        if (!song) return;
        // If multiple songs selected and right-clicked song is selected, show multi-menu
        if (_selectedSongIds.size > 1 && _selectedSongIds.has(songId)) {
            const selectedSongs = _getSelectedSongs();
            showMultiTrackContextMenu(selectedSongs, e.clientX, e.clientY);
        } else {
            showTrackContextMenu(song, e.clientX, e.clientY);
        }
    });
    tbody.addEventListener('dblclick', (e) => {
        const tr = e.target.closest('tr');
        if (!tr || !tr.dataset.id) return;
        const song = _songs.find(s => s.id === parseInt(tr.dataset.id));
        if (song) playNowTrack(song);
    });
    tbody.addEventListener('dragstart', (e) => {
        const tr = e.target.closest('tr');
        if (!tr || !tr.dataset.id) return;
        _rowDragged = true;
        const songId = parseInt(tr.dataset.id);
        const song = _songs.find(s => s.id === songId);
        if (!song) return;
        e.dataTransfer.effectAllowed = 'copy';
        // If dragging a selected song, drag all selected
        let dragData;
        if (_selectedSongIds.has(songId) && _selectedSongIds.size > 1) {
            dragData = JSON.stringify({ songs: _getSelectedSongs().map(s => ({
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
    tbody.addEventListener('dragend', () => { _rowDragged = false; });
    _listenersSetup = true;
    }

    // ── Virtual scrolling ──
    const ROW_HEIGHT = 42;
    const OVERSCAN = 20;
    const scrollContainer = document.querySelector('#library-content') || document.querySelector('.tracks-table-wrapper');
    if (!scrollContainer) return;

    // Spacer rows to maintain scrollbar height
    const savedWidths = config.get('tracks_col_widths', {});
    let topSpacer = tbody.querySelector('#vscroll-top');
    let bottomSpacer = tbody.querySelector('#vscroll-bottom');
    if (!topSpacer) {
        topSpacer = document.createElement('tr');
        topSpacer.id = 'vscroll-top';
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
        bottomSpacer.id = 'vscroll-bottom';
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
        // Always paint at least 30 rows to fill the viewport on first load
        const minRows = Math.max(30, Math.ceil(viewportH / ROW_HEIGHT) + OVERSCAN);
        const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
        const endIdx = Math.min(total, startIdx + minRows);

        // Remove old data rows (keep spacers)
        Array.from(tbody.querySelectorAll('tr[data-id]')).forEach(r => r.remove());

        topSpacer.style.height = (startIdx * ROW_HEIGHT) + 'px';
        bottomSpacer.style.height = ((total - endIdx) * ROW_HEIGHT) + 'px';

        const frag = document.createDocumentFragment();
        for (let i = startIdx; i < endIdx; i++) {
            const song = filtered[i];
            const tr = document.createElement('tr');
            tr.dataset.id = song.id;
            tr.draggable = true;
            tr.innerHTML = renderRowCellsHTML(song);
            frag.appendChild(tr);
        }
        tbody.insertBefore(frag, bottomSpacer);
        _applyColWidths();
    }

    // Scroll listener - remove old, add new (updated closure)
    if (_paintVisibleRows) {
        scrollContainer.removeEventListener('scroll', _paintVisibleRows);
    }
    scrollContainer.addEventListener('scroll', paintVisibleRows, { passive: true });

    _paintVisibleRows = paintVisibleRows;

    paintVisibleRows();

    if (countEl) {
        const totalDuration = filtered.reduce((sum, s) => sum + (s.duration_ms || 0), 0);
        countEl.textContent = `${filtered.length} song${filtered.length !== 1 ? 's' : ''} - ${formatDuration(totalDuration)}`;
    }

    _applyColWidths();
    _perf('renderCompact total', started);
}

// ── Build a card element for detailed mode ──
function buildCard(song) {
    const coverSrc = song.cover_art_path && song.cover_art_path !== 'not-found'
        ? localUrl(song.cover_art_path)
        : '';
    const genre = song.genre || '';
    const year = song.year || '';
    const bpm = song.bpm ? Math.round(song.bpm) + ' BPM' : '';
    const key = song.key || '';
    const plays = song.play_count || 0;
    const album = song.album || '';
    const artistAlbum = [song.artist || '', album].filter(Boolean).join(' - ');
    const yearTags = [year, bpm, key].filter(Boolean).join(' · ');
    const dur = formatDuration(song.duration_ms || 0);
    const genreHtml = genre ? genre.split(',').filter((g) => g.trim()).map((g) => `<span class="track-link" onclick="event.stopPropagation(); navigateToTracks('${escHtml(g.trim())}')">${escHtml(g.trim())}</span>`).join(', ') : '';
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
            ${artistAlbum ? `<div class="tc-artist-row"><span class="tc-row-left"><span class="track-link" data-artist="${escHtml(song.artist || '')}">${escHtml(song.artist || '')}</span>${album ? ` - <span class="track-link" data-album="${escHtml(album)}" data-artist="${escHtml(song.artist || '')}">${escHtml(album)}</span>` : ''}</span>${plays ? `<span class="tc-row-right">${plays} play${plays !== 1 ? 's' : ''}</span>` : ''}</div>` : ''}
            <div class="tc-meta-row">${yearTags || genreHtml ? `<span class="tc-row-left">${genreHtml}${yearTags ? (genreHtml ? ' · ' : '') + escHtml(yearTags) : ''}</span>` : `<span class="tc-row-left"></span>`}<span class="tc-row-right">${dur}</span></div>
        </div>
    `;

    card.addEventListener('click', (e) => {
        if (e.target.closest('.heart-icon') || e.target.closest('.track-link')) return;
        const multi = e.ctrlKey || e.metaKey;
        const range = e.shiftKey;
        _toggleTrackSelection(song.id || 0, multi, range);
        // Update visual state for all visible cards
        document.querySelectorAll('.track-card').forEach(c => {
            const id = parseInt(c.dataset.id);
            c.classList.toggle('selected', _selectedSongIds.has(id));
        });
    });
    card.addEventListener('dblclick', (e) => {
        if (e.target.closest('.heart-icon') || e.target.closest('.track-link')) return;
        playNowTrack(song);
    });
    // Play button overlay
    card.querySelector('.play-overlay')?.addEventListener('click', (e) => {
        e.stopPropagation();
        playNowTrack(song);
    });
    card.draggable = true;
    card.addEventListener('dragstart', (e) => {
        e.dataTransfer.effectAllowed = 'copy';
        let dragData;
        if (_selectedSongIds.has(song.id || 0) && _selectedSongIds.size > 1) {
            dragData = JSON.stringify({ songs: _getSelectedSongs().map(s => ({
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
    card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (_selectedSongIds.size > 1 && _selectedSongIds.has(song.id || 0)) {
            const selectedSongs = _getSelectedSongs();
            showMultiTrackContextMenu(selectedSongs, e.clientX, e.clientY);
        } else {
            showTrackContextMenu(song, e.clientX, e.clientY);
        }
    });
    card.querySelectorAll('.heart-icon').forEach(icon => {
        icon.addEventListener('click', (e) => {
            e.stopPropagation();
            const rating = parseInt(icon.dataset.rating);
            const currentRating = song.rating === rating ? 0 : rating;
            song.rating = currentRating;
            bridge.setSongRating(song.id, currentRating);
            _sortedFiltered = [];
            // Update heart icons in-place
            const heartLike = card.querySelector('.heart-icon[data-rating="2"]');
            const heartDislike = card.querySelector('.heart-icon[data-rating="1"]');
            if (heartLike) heartLike.classList.toggle('active', currentRating === 2);
            if (heartDislike) heartDislike.classList.toggle('active', currentRating === 1);
        });
    });
    return card;
}

function expandRow(tr, song) {
    _expandedId = song.id;
    const cols = tr.querySelectorAll('td').length;
    const detail = document.createElement('tr');
    detail.className = 'track-expanded-row';
    detail.innerHTML = `
        <td colspan="${cols}" style="padding:0;">
            <div class="track-expanded">${renderExpandedHTML(song)}</div>
        </td>`;
    tr.after(detail);
}

function collapseExpanded() {
    if (_expandedId === null) return;
    const el = document.querySelector('.track-expanded-row');
    if (el) el.remove();
    _expandedId = null;
}

// ── Detailed Mode (card grid) ──

function renderDetailed() {
    const started = performance.now();
    _buildHeader();
    _perf('renderDetailed header', started);

    const tbody = document.getElementById('tracks-tbody');
    const empty = document.getElementById('tracks-empty');
    const countEl = document.getElementById('library-count');
    const wrapper = document.querySelector('.tracks-table-wrapper');
    const stickyThead = document.querySelector('.tracks-sticky-header thead');

    if (!tbody) return;

    // Show sticky header for sorting
    if (stickyThead) stickyThead.style.display = '';

    // Hide the scrollable table wrapper, replace with card grid
    if (wrapper) wrapper.style.display = 'none';
    let grid = document.getElementById('track-card-grid');
    if (!grid) {
        grid = document.createElement('div');
        grid.id = 'track-card-grid';
        grid.className = 'track-card-grid';
        const tracksSection = document.querySelector('.tracks-table-wrapper')?.parentNode;
        if (tracksSection) tracksSection.appendChild(grid);
    }
    grid.style.display = 'grid';
    grid.innerHTML = '';

    const filtered = getFilteredSorted();

    if (filtered.length === 0) {
        empty.style.display = 'block';
    } else {
        empty.style.display = 'none';
    }

    if (_paintDetailedRows) {
        grid.removeEventListener('scroll', _paintDetailedRows);
        document.querySelector('#library-content')?.removeEventListener('scroll', _paintDetailedRows);
        _paintDetailedRows = null;
    }
    const libraryScroll = document.querySelector('#library-content');
    if (_paintVisibleRows && libraryScroll) {
        libraryScroll.removeEventListener('scroll', _paintVisibleRows);
        _paintVisibleRows = null;
    }

    if (!_gridLinkListener) {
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
        _gridLinkListener = true;
    }

    const total = filtered.length;
    const cardHeight = parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--compact-card-h')
    ) || 80;
    const rowHeight = cardHeight + 6;
    const overscan = 6;
    const templateNow = () => {
        const template = getComputedStyle(grid).gridTemplateColumns;
        if (template && template !== 'none') return template;
        const size = parseInt(config.get('card_size', 2), 10);
        const minW = [0, 200, 260, 400][size] || 250;
        const maxW = [0, 260, 340, 520][size] || 360;
        const gap = 6;
        const avail = grid.offsetWidth || 0;
        const cols = avail ? Math.max(1, Math.floor((avail + gap) / (minW + gap))) : 1;
        const raw = avail ? (avail - (cols - 1) * gap) / cols : minW;
        const cardW = Math.min(maxW, Math.max(minW, Math.round(raw)));
        return `repeat(${cols}, ${cardW}px)`;
    };
    const initialTemplate = templateNow();
    const initialCols = initialTemplate.split(' ').filter(Boolean).length || 1;
    const spacer = document.createElement('div');
    spacer.style.gridColumn = '1 / -1';
    spacer.style.height = `${Math.ceil(total / initialCols) * rowHeight}px`;
    spacer.style.pointerEvents = 'none';
    grid.style.position = 'relative';
    grid.style.overflowAnchor = 'none';
    grid.appendChild(spacer);

    const paintDetailedRows = (scroller = null) => {
        const paintStart = performance.now();
        const scrollElement = scroller || (
            grid.scrollHeight > grid.clientHeight + 2 ? grid : libraryScroll
        );
        const usingGrid = scrollElement === grid;
        let scrollTop = 0;
        let viewportH = grid.clientHeight;
        if (usingGrid) {
            scrollTop = grid.scrollTop;
            _detailedScrollTop = scrollTop;
        } else {
            const libraryTop = libraryScroll.getBoundingClientRect().top;
            const gridTop = grid.getBoundingClientRect().top;
            scrollTop = Math.max(0, libraryTop - gridTop);
            viewportH = libraryScroll.clientHeight;
        }

        const template = templateNow();
        const cols = template.split(' ').filter(Boolean).length || 1;
        const rows = Math.ceil(total / cols);
        spacer.style.height = `${rows * rowHeight}px`;
        const startRow = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
        const endRow = Math.min(rows, Math.ceil((scrollTop + viewportH) / rowHeight) + overscan);
        const startIdx = startRow * cols;
        const endIdx = Math.min(total, endRow * cols);

        grid.querySelectorAll('.track-card-row').forEach((row) => row.remove());
        const frag = document.createDocumentFragment();
        for (let row = startRow; row < endRow; row++) {
            const rowEl = document.createElement('div');
            rowEl.className = 'track-card-row';
            rowEl.style.position = 'absolute';
            rowEl.style.left = '4px';
            rowEl.style.right = '4px';
            rowEl.style.top = `${row * rowHeight}px`;
            rowEl.style.display = 'grid';
            rowEl.style.gridTemplateColumns = template;
            rowEl.style.gap = '6px';
            for (let i = row * cols; i < Math.min(total, (row + 1) * cols); i++) {
                rowEl.appendChild(buildCard(filtered[i]));
            }
            frag.appendChild(rowEl);
        }
        grid.appendChild(frag);
        _perf(
            `paintDetailedRows ${startIdx}-${endIdx}/${total} ` +
            `scroller=${usingGrid ? "grid" : "page"} cols=${cols} ` +
            `scrollTop=${Math.round(scrollTop)} viewport=${Math.round(viewportH)} ` +
            `rowH=${Math.round(rowHeight)}`,
            paintStart,
        );
    };

    const paintFromScroll = (event) => paintDetailedRows(event.currentTarget);
    _paintDetailedRows = paintFromScroll;
    grid.addEventListener('scroll', paintFromScroll, { passive: true });
    if (libraryScroll) {
        libraryScroll.addEventListener('scroll', paintFromScroll, { passive: true });
    }
    const maxScroll = Math.max(0, Math.ceil(total / initialCols) * rowHeight - grid.clientHeight);
    grid.scrollTop = Math.max(0, Math.min(_detailedScrollTop, maxScroll));
    paintDetailedRows();
    requestAnimationFrame(() => {
        const section = document.getElementById('section-tracks');
        if (section && section.style.display !== 'none') paintDetailedRows();
    });

    if (countEl) {
        const totalDuration = filtered.reduce((sum, s) => sum + (s.duration_ms || 0), 0);
        countEl.textContent = `${filtered.length} song${filtered.length !== 1 ? 's' : ''} - ${formatDuration(totalDuration)}`;
    }
    _perf('renderDetailed total', started);
}

// ── Shared helpers ──

function showTrackContextMenu(song, x, y) {
    const items = buildContextMenuItems(song);
    // Override Like/Dislike with tracks-specific versions that re-render
    const likeItem = items.find(i => i.label === 'Like');
    const dislikeItem = items.find(i => i.label === 'Dislike');
    if (likeItem) likeItem.action = () => {
        bridge.setSongRating(song.id, song.rating === 2 ? 0 : 2);
        song.rating = song.rating === 2 ? 0 : 2;
        _sortedFiltered = [];
        renderTracks();
    };
    if (dislikeItem) dislikeItem.action = () => {
        bridge.setSongRating(song.id, song.rating === 1 ? 0 : 1);
        song.rating = song.rating === 1 ? 0 : 1;
        _sortedFiltered = [];
        renderTracks();
    };
    showContextMenu(items, x, y);
}

function showMultiTrackContextMenu(songs, x, y) {
    showContextMenu(buildMultiSongContextMenu(songs, () => {
        _selectedSongIds.clear();
        _lastClickedId = null;
        document.querySelectorAll('.tracks-table tbody tr.selected').forEach(el => el.classList.remove('selected'));
    }), x, y);
}

function playNowTrack(song) {
    if (!song.file_path) return;
    playNow([song]);
}

// ── View Toggle ──

function setupViewToggles() {
    const compactBtn = document.getElementById('view-compact');
    const detailedBtn = document.getElementById('view-detailed');
    if (!compactBtn || !detailedBtn) return;
    const update = () => {
        compactBtn.classList.toggle('active', _viewMode === 'compact');
        detailedBtn.classList.toggle('active', _viewMode === 'detailed');
    };
    compactBtn.addEventListener('click', () => {
        _viewMode = 'compact';
        config.set('tracks_view_mode', 'compact');
        update();
        collapseExpanded();
        renderTracks();
    });
    detailedBtn.addEventListener('click', () => {
        _viewMode = 'detailed';
        config.set('tracks_view_mode', 'detailed');
        update();
        renderTracks();
    });
    update();
}

// ── Column Editor (gear icon panel) ──

let _columnPanelOpen = false;
let _draggingChip = null;     // the chip element being dragged
let _draggingChipKey = null;  // the column key being dragged

function setupColumnEditor() {
    const gearBtn = document.getElementById('view-columns');
    const panel = document.getElementById('columns-panel');
    const chipsContainer = document.getElementById('columns-chips');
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

    // Listen for column changes to refresh chips if panel is open
    document.addEventListener('tracks-columns-changed', () => {
        if (_columnPanelOpen) renderColumnChips();
    });
}

function renderColumnChips() {
    const chipsContainer = document.getElementById('columns-chips');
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

        // Drag from pool to header
        chip.addEventListener('dragstart', (e) => {
            _draggingChip = chip;
            _draggingChipKey = entry.key;
            chip.classList.add('dragging');
            e.dataTransfer.effectAllowed = 'copy';
            e.dataTransfer.setData('text/plain', entry.key);
        });
        chip.addEventListener('dragend', () => {
            chip.classList.remove('dragging');
            _draggingChip = null;
            _draggingChipKey = null;
            clearHeaderDropIndicators();
        });

        chipsContainer.appendChild(chip);
    }

    // Make the chips container a drop target for headers being dragged out
    chipsContainer.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
    });
    chipsContainer.addEventListener('drop', (e) => {
        e.preventDefault();
        const key = e.dataTransfer.getData('text/plain');
        if (key && !isChipKey(key)) {
            // Header column dragged to pool - hide it
            setColumnVisible(key, false);
        }
        clearHeaderDropIndicators();
    });
}

function isChipKey(key) {
    // Check if this key is a chip (hidden column) - prevent hiding title/cover
    return key === 'title' || key === 'cover_art_path';
}

function clearHeaderDropIndicators() {
    document.querySelectorAll('.tracks-sticky-header th').forEach(th => {
        th.classList.remove('drag-over-left', 'drag-over-right');
    });
}

// ── Sorting ──

export function initSorting() {
    const headerThs = document.querySelectorAll('.tracks-sticky-header table th[data-sort]');
    const _dragFlags = new WeakMap();
    headerThs.forEach(th => {
        th.addEventListener('click', () => {
            if (_dragFlags.get(th)) { _dragFlags.set(th, false); return; }
            const key = th.dataset.sort;
            if (_sortKey === key) {
                _sortDir = _sortDir === 'asc' ? 'desc' : 'asc';
            } else {
                _sortKey = key;
                _sortDir = 'asc';
            }
            document.querySelectorAll('.tracks-sticky-header table th, .tracks-table th').forEach(h => {
                h.classList.remove('sorted-asc', 'sorted-desc');
            });
            th.classList.add(_sortDir === 'asc' ? 'sorted-asc' : 'sorted-desc');
            renderTracks();
        });
    });

    // Column resize handles - clean up any existing ones first
    document.querySelectorAll('.th-resize-handle').forEach(h => h.remove());
    const allThs = document.querySelectorAll('.tracks-sticky-header table th');
    allThs.forEach((th, i) => {
        if (i === 0) return; // cover - not resizable
        const handle = document.createElement('div');
        handle.className = 'th-resize-handle';
        th.appendChild(handle);

        let startX = 0, startWidth = 0, nextStartWidth = 0;
        let bodyCells = [], nextBodyCells = [];
        let dragging = false;
        const nextTh = allThs[i + 1];

        function onMove(e) {
            if (!dragging) return;
            const delta = e.clientX - startX;
            const newWidth = Math.max(30, startWidth + delta);
            const newNextWidth = Math.max(30, nextStartWidth - delta);
            const setCol = (el, w) => { el.style.width = w + 'px'; el.style.minWidth = w + 'px'; };
            setCol(th, newWidth);
            setCol(nextTh, newNextWidth);
            bodyCells.forEach(td => { if (td) setCol(td, newWidth); });
            nextBodyCells.forEach(td => { if (td) setCol(td, newNextWidth); });
            _colWidths[th.dataset.col || 'title'] = newWidth;
            _colWidths[nextTh.dataset.col || ('next_' + i)] = newNextWidth;
        }

        function onUp() {
            if (!dragging) return;
            dragging = false;
            handle.classList.remove('active');
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            document.removeEventListener('mousemove', onMove);
            _dragFlags.set(th, true);
            config.set('tracks_col_widths', _colWidths);
        }

        handle.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            startX = e.clientX;
            startWidth = th.offsetWidth;
            nextStartWidth = nextTh.offsetWidth;
            dragging = true;
            handle.classList.add('active');
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            const rows = document.querySelectorAll('#tracks-tbody tr');
            bodyCells = Array.from(rows).map(tr => { const tds = tr.querySelectorAll('td'); return i < tds.length ? tds[i] : null; });
            nextBodyCells = Array.from(rows).map(tr => { const tds = tr.querySelectorAll('td'); return (i + 1) < tds.length ? tds[i + 1] : null; });
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });

        document.addEventListener('mouseup', onUp);
    });

    // ── Header drag-to-reorder + drag-to-pool ──
    const reorderThs = document.querySelectorAll('.tracks-sticky-header table th[data-col]');
    let _headerDragKey = null;

    reorderThs.forEach((th) => {
        const colKey = th.dataset.col;
        if (!colKey || colKey === 'title' || colKey === 'cover_art_path') return;

        th.draggable = true;
        th.addEventListener('dragstart', (e) => {
            _headerDragKey = colKey;
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', colKey);
            th.classList.add('dragging');
        });
        th.addEventListener('dragend', () => {
            th.classList.remove('dragging');
            _headerDragKey = null;
            clearHeaderDropIndicators();
        });
        th.addEventListener('dragover', (e) => {
            if (!_headerDragKey || _headerDragKey === colKey) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const rect = th.getBoundingClientRect();
            const midX = rect.left + rect.width / 2;
            clearHeaderDropIndicators();
            if (e.clientX < midX) {
                th.classList.add('drag-over-left');
            } else {
                th.classList.add('drag-over-right');
            }
        });
        th.addEventListener('dragleave', () => {
            th.classList.remove('drag-over-left', 'drag-over-right');
        });
        th.addEventListener('drop', (e) => {
            e.preventDefault();
            clearHeaderDropIndicators();
            const dragKey = _headerDragKey || e.dataTransfer.getData('text/plain');
            if (!dragKey || dragKey === colKey) return;

            const visibleKeys = getVisibleColumns();
            const fromIdx = visibleKeys.indexOf(dragKey);
            let toIdx = visibleKeys.indexOf(colKey);
            if (toIdx < 0) return;

            const rect = th.getBoundingClientRect();
            const midX = rect.left + rect.width / 2;
            const insertAfter = e.clientX >= midX;

            if (fromIdx < 0) {
                // Dragging from pool - add column
                setColumnVisible(dragKey, true);
            } else {
                // Reorder within header
                const newOrder = visibleKeys.filter(k => k !== 'title' && k !== 'cover_art_path');
                const from = newOrder.indexOf(dragKey);
                const to = newOrder.indexOf(colKey);
                if (from < 0 || to < 0) return;
                const [moved] = newOrder.splice(from, 1);
                const insertAt = insertAfter ? (from < to ? to : to + 1) : (from < to ? to - 1 : to);
                newOrder.splice(Math.max(0, insertAt), 0, moved);
                // Build entries: visible reordered + hidden at end
                const entries = newOrder.map(k => ({ key: k, visible: true }));
                const allToggleable = getColumnEntries().map(e => e.key);
                for (const k of allToggleable) {
                    if (!newOrder.includes(k)) entries.push({ key: k, visible: false });
                }
                saveColumnEntries(entries);
            }
        });
    });
}

// ── Search ──

export function initSearch() {
    const input = document.getElementById('library-search');
    if (!input) return;
    let timer = null;
    input.addEventListener('input', () => {
        _searchQuery = input.value;
        clearTrackSelection();
        clearTimeout(timer);
        timer = setTimeout(() => {
            _sortedFiltered = [];
            renderTracks();
        }, 120);
    });
}

// ── Helpers ──

function formatDuration(ms) {
    const totalSec = Math.floor(ms / 1000);
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    return `${min}:${String(sec).padStart(2, '0')}`;
}

function _applyColWidths() {
    const widths = config.get('tracks_col_widths', {});
    const ths = document.querySelectorAll('#section-tracks .tracks-sticky-header table th');
    const idxMap = {};
    ths.forEach((th, i) => {
        const key = th.dataset.col || 'num';
        idxMap[key] = i;
    });
    for (const [key, width] of Object.entries(widths)) {
        const i = idxMap[key];
        if (i === undefined) continue;
        const th = ths[i];
        if (th) { th.style.width = width + 'px'; th.style.minWidth = width + 'px'; }
        document.querySelectorAll('#tracks-tbody tr[data-id]').forEach(tr => {
            const td = tr.querySelectorAll('td')[i];
            if (td) { td.style.width = width + 'px'; td.style.minWidth = width + 'px'; }
        });
    }
}

function escHtml(s) {
    const div = document.createElement('div');
    div.textContent = s;
    return div.innerHTML;
}

// ── Init ──

export function initTracks() {
    if (_initialized) {
        if (bridge.isReady()) loadTracks();
        return;
    }
    const started = performance.now();
    _viewMode = config.get('tracks_view_mode', 'detailed');
    initSorting();
    initSearch();
    setupViewToggles();
    setupColumnEditor();
    window.addEventListener('resize', () => {
        if (!_initialized || _viewMode !== 'detailed') return;
        const section = document.getElementById('section-tracks');
        if (!section || section.style.display === 'none') return;
        if (_tracksResizeTimer) clearTimeout(_tracksResizeTimer);
        _tracksResizeTimer = setTimeout(() => {
            _tracksResizeTimer = null;
            renderTracks();
        }, 160);
    });
    document.addEventListener('card-size-changed', () => {
        if (!_initialized || _viewMode !== 'detailed') return;
        const section = document.getElementById('section-tracks');
        if (!section || section.style.display === 'none') return;
        renderTracks();
    });
    loadTracks();
    _initialized = true;
    _perf(`initTracks (${_viewMode})`, started);
}
