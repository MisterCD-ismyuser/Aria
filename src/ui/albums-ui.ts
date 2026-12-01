// ── Albums Page ──
//
// Displays all albums from every artist in a card grid. Clicking a card
// opens the shared album detail view (rendered inline, no hash change).
// Shared with the Artists page via src/ui/album-detail.ts.

import * as bridge from '../../bridge.js';
import * as config from '../../config.js';
import { showPlaylistSpinner } from '../../src/player/controls/library-mini.ts';
import { renderAlbumDetail, SongRowCallbacks, buildContextMenuItems } from './album-detail.js';
import { showContextMenu } from './context-menu.js';
import { sendToBurnQueue } from './burn-queue.ts';
import { VirtualGrid } from './virtual-grid.ts';
import { escHtml, localUrlVersioned } from './shared.js';
import {
    playNow,
    playNext,
    addToQueueAction,
    startSmartDjAction,
} from '../../src/player/queue-actions.ts';

let _subView: 'grid' | 'album' = 'grid';
let _currentArtist = '';
let _currentAlbum = '';
let _allAlbums: any[] = [];
let _savedScrollTop = 0;
let _virtualGrid: VirtualGrid | null = null;
let _viewMode: 'detailed' | 'compact' = 'detailed';

export function mountAlbums() {
    const section = document.getElementById('section-albums');
    if (!section) return;

    // Re-populate after a library import/change (this page only loads once,
    // on first visit, so without this it stays empty until restart).
    document.addEventListener('library-songs-changed', () => {
        refreshAlbums();
    });

    document.addEventListener('hover-controls-changed', () => {
        if (_subView === 'grid') render(section);
    });

    document.addEventListener('grid-layout-updated', () => {
        if (_subView === 'grid' && section.style.display !== 'none') _virtualGrid?.refresh();
    });

    if (bridge.isReady()) {
        loadAndRender(section);
    } else {
        document.addEventListener('bridge-ready', () => loadAndRender(section), { once: true });
    }
}

/** Re-fetch the album list and re-render the current view. Safe to call
 *  any time: if the bridge isn't ready or the section isn't mounted it
 *  no-ops. If the currently-open album was removed, snaps back to the grid. */
export async function refreshAlbums() {
    if (!bridge.isReady()) return;
    const section = document.getElementById('section-albums');
    if (!section) return;
    _allAlbums = [];
    await loadAndRender(section);
    if (_subView !== 'grid' && _currentAlbum) {
        const stillThere = _allAlbums.some(
            (a: any) => a.album === _currentAlbum && a.artist === _currentArtist,
        );
        if (!stillThere) {
            _subView = 'grid';
            _currentArtist = '';
            _currentAlbum = '';
            _savedScrollTop = 0;
            render(section);
        }
    }
}

async function loadAndRender(section: HTMLElement) {
    if (_allAlbums.length === 0) {
        try {
            const raw = bridge.getAllAlbums();
            const json = (raw && typeof raw.then === 'function') ? await raw : raw;
            _allAlbums = JSON.parse(json || '[]');
        } catch (_) { _allAlbums = []; }
    }
    _viewMode = config.get('albums_view_mode', 'detailed');
    (window as any).__selectAlbum = (artist: string, album: string) => {
        _currentArtist = artist;
        _currentAlbum = album;
        _subView = 'album';
        render(section);
    };
    // Pick up pending album selection from tracks/home pages
    const pending = (window as any)._pendingAlbumSelect;
    if (pending) {
        delete (window as any)._pendingAlbumSelect;
        _currentArtist = pending.artist;
        _currentAlbum = pending.album;
        _subView = 'album';
    }
    render(section);
}

/** Leave the album detail sub-view back to the albums grid.
 *  Used by the active-nav "go to top" action. */
export function resetAlbumsToGrid(): void {
    if (_subView === 'grid') return;
    _subView = 'grid';
    _currentArtist = '';
    _currentAlbum = '';
    _savedScrollTop = 0;
    const section = document.getElementById('section-albums');
    if (section) render(section);
}

function render(section: HTMLElement) {
    if (_virtualGrid) {
        if (_subView === 'grid') _savedScrollTop = _virtualGrid.getScrollTop();
        _virtualGrid.destroy();
        _virtualGrid = null;
    }
    section.innerHTML = TEMPLATE_WRAPPER;
    const wrap = section.querySelector('#albums-content-wrap');
    if (!wrap) return;

    if (_subView === 'album' && _currentArtist && _currentAlbum) {
        renderAlbumDetail({
            host: wrap as HTMLElement,
            currentArtist: _currentArtist,
            currentAlbum: _currentAlbum,
            onBack: () => {
                _subView = 'grid';
                render(section);
            },
            songRowCallbacks: {
                onClick: () => {}, // no-op: use double-click to play
                onDblClick: (song) => {
                    if (!song.file_path) return;
                    playNow([song]);
                },
                onContextMenu: (song, x, y) => {
                    showContextMenu(buildContextMenuItems(song), x, y);
                },
            },
        });
    } else {
        renderAlbumGrid(wrap as HTMLElement);
    }
    if (_subView !== 'grid') {
        requestAnimationFrame(() => {
            const lc = document.getElementById('library-content');
            if (lc) lc.scrollTop = 0;
        });
    }
}

// ── Album Grid ──

function renderAlbumGrid(host: HTMLElement) {
    _subView = 'grid';
    host.innerHTML = GRID_TEMPLATE;
    host.style.paddingTop = '0';
    updateViewToggleButtons(host);

    const grid = host.querySelector('#albums-grid') as HTMLElement;
    if (!grid) return;
    grid.style.flex = '0 0 auto';
    grid.style.minHeight = '0';
    grid.style.overflow = 'visible';

    const searchInput = host.querySelector('#album-search') as HTMLInputElement;
    if (searchInput) {
        let debounce: ReturnType<typeof setTimeout>;
        let searchToken = 0;
        searchInput.addEventListener('input', () => {
            clearTimeout(debounce);
            debounce = setTimeout(async () => {
                const q = searchInput.value.toLowerCase().trim();
                const countEl = host.querySelector('#album-count');
                if (!q) {
                    renderVirtualAlbumGrid(grid, _allAlbums);
                    if (countEl) countEl.textContent = `${_allAlbums.length} album${_allAlbums.length !== 1 ? 's' : ''}`;
                    return;
                }
                const token = ++searchToken;
                const matchMap = new Map<string, any[]>();
                try {
                    const raw = bridge.searchSongs(q);
                    const json = (raw && typeof raw.then === 'function') ? await raw : raw;
                    if (token !== searchToken) return;
                    const songs = JSON.parse(json || '[]') as any[];
                    for (const s of songs) {
                        if (!s.album || !s.artist) continue;
                        // Only song-title matches list a song under the album card;
                        // album/artist-name matches are covered by the direct filter.
                        if (!(s.title || '').toLowerCase().includes(q)) continue;
                        const key = s.artist.toLowerCase() + '\u0000' + s.album.toLowerCase();
                        let arr = matchMap.get(key);
                        if (!arr) { arr = []; matchMap.set(key, arr); }
                        if (!arr.some(x => x.id === s.id)) arr.push(s);
                    }
                } catch (_) {}

                const items = _allAlbums.filter(a => {
                    if (a.album.toLowerCase().includes(q) || a.artist.toLowerCase().includes(q)) return true;
                    return matchMap.has(a.artist.toLowerCase() + '\u0000' + a.album.toLowerCase());
                }).map(a => ({ album: a, match: matchMap.get(a.artist.toLowerCase() + '\u0000' + a.album.toLowerCase()) }));
                if (_virtualGrid) {
                    _savedScrollTop = _virtualGrid.getScrollTop();
                    _virtualGrid.destroy();
                    _virtualGrid = null;
                }
                grid.scrollTop = 0;
                renderSearchAlbumResults(grid, items);
                if (countEl) countEl.textContent = `${items.length} album${items.length !== 1 ? 's' : ''}`;
            }, 200);
        });
    }

    renderVirtualAlbumGrid(grid, _allAlbums);

    const countEl = host.querySelector('#album-count');
    if (countEl) countEl.textContent = `${_allAlbums.length} album${_allAlbums.length !== 1 ? 's' : ''}`;

}

function renderVirtualAlbumGrid(grid: HTMLElement, albums: any[]): void {
    _virtualGrid?.destroy();
    if (albums.length === 0) {
        _virtualGrid = null;
        grid.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:40px; color:var(--text-muted);">No albums found.</div>';
        return;
    }
    grid.innerHTML = '';
    grid.scrollTop = 0;
    const pageScroller = document.getElementById('library-content') as HTMLElement | null;
    _virtualGrid = new VirtualGrid({
        scroller: pageScroller || grid,
        content: grid,
        customScrollbar: false,
        gap: 12,
        overscan: 6,
        estimateRowHeight: (_columns, template) => {
            if (_viewMode === 'compact') {
                const height = parseFloat(
                    getComputedStyle(document.documentElement).getPropertyValue('--compact-card-h'),
                ) || 80;
                return height + 12;
            }
            const match = template.match(/([\d.]+)px/);
            return (match ? parseFloat(match[1]) : 240) + 70;
        },
        renderRow: (row, start, end) => {
            for (let i = start; i < end; i++) row.appendChild(buildAlbumCard(albums[i]));
        },
    });
    const virtualGrid = _virtualGrid;
    virtualGrid.setTotal(albums.length, false);
    if (_savedScrollTop > 0) {
        const scrollPos = _savedScrollTop;
        _savedScrollTop = 0;
        requestAnimationFrame(() => {
            if (_virtualGrid === virtualGrid) virtualGrid.setScrollTop(scrollPos);
        });
    }
}

function renderSearchAlbumResults(grid: HTMLElement, items: { album: any; match?: any[] }[]) {
    grid.innerHTML = '';
    if (items.length === 0) {
        grid.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:40px; color:var(--text-muted);">No albums found.</div>';
        return;
    }
    for (const it of items) {
        grid.appendChild(buildAlbumCard(it.album, it.match));
    }
}

function buildAlbumCard(album: any, match?: any[]): HTMLElement {
    // Search results always use the detailed card so the match list is visible.
    const isCompact = !match && _viewMode === 'compact';
    const showHover = config.get('hover_controls_cards', false);
    const coverSrc = album.cover_art_path && album.cover_art_path !== 'not-found'
        ? localUrlVersioned(album.cover_art_path, album.cover_art_version)
        : '';
    const yearStr = album.year ? String(album.year) : '';
    const songCount = album.song_count || 0;

    const card = document.createElement('div');
    card.className = isCompact ? 'compact-card' : 'album-card';

    const overlayHtml = showHover
        ? `<div class="mp-card-overlay" style="display:none; position:absolute; inset:0; background:rgba(0,0,0,0.5); flex-direction:column; align-items:center; justify-content:center; gap:12px;"><button class="mp-play-now" title="Play Now" style="width:48px; height:48px; border-radius:50%; border:none; background:var(--accent); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(22px + var(--font-offset)); transition:transform 0.15s, box-shadow 0.15s;"><i class="fas fa-play" style="margin-left:2px;"></i></button><div style="display:flex; gap:10px;"><button class="mp-card-btn" data-action="queue" title="Add to Queue" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-list"></i></button><button class="mp-card-btn" data-action="next" title="Play Next" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-forward-step"></i></button><button class="mp-card-btn" data-action="smartdj" title="Start Smart DJ" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-wand-magic-sparkles"></i></button></div></div>`
        : '';

    async function fetchAlbumSongs(): Promise<any[]> {
        try {
            const raw = bridge.getSongsByAlbum(album.album);
            const json = (raw && typeof raw.then === 'function') ? await raw : raw;
            return JSON.parse(json || '[]');
        } catch (_) { return []; }
    }

    if (isCompact) {
        card.innerHTML = `
            <div class="compact-cover" style="position:relative;">
                ${coverSrc ? `<img src="${coverSrc}" loading="lazy" decoding="async" style="width:100%; height:100%; object-fit:cover;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><i class="album-icon" style="display:none; color:var(--text-muted);"></i>` : '<i class="album-icon" style="color:var(--text-muted);"></i>'}
                ${overlayHtml}
            </div>
            <div class="compact-info-stack">
                <span class="compact-name">${escHtml(album.album)}</span>
                <span class="compact-meta">${yearStr ? yearStr + ' · ' : ''}${songCount} song${songCount !== 1 ? 's' : ''}</span>
            </div>
        `;
    } else {
        card.innerHTML = `
            <div class="album-card-cover" style="position:relative;">
                ${coverSrc ? `<img src="${coverSrc}" loading="lazy" decoding="async" style="width:100%; height:100%; object-fit:cover;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><i class="album-icon" style="display:none; color:var(--text-muted);"></i>` : '<i class="album-icon" style="color:var(--text-muted);"></i>'}
                ${overlayHtml}
            </div>
            <div class="album-card-info">
                <div class="album-card-name">${escHtml(album.album)}</div>
                <div class="album-card-meta" style="color:var(--accent);">${escHtml(album.artist || 'Unknown Artist')}</div>
                <div class="album-card-meta">${yearStr ? yearStr + ' · ' : ''}${songCount} song${songCount !== 1 ? 's' : ''}</div>
            </div>
        `;
    }

    if (showHover) {
        const overlay = card.querySelector('.mp-card-overlay');
        card.addEventListener('mouseenter', () => { if (overlay) (overlay as HTMLElement).style.display = 'flex'; });
        card.addEventListener('mouseleave', () => { if (overlay) (overlay as HTMLElement).style.display = 'none'; });

        overlay?.querySelector('.mp-play-now')?.addEventListener('click', async (e) => {
            e.stopPropagation();
            showPlaylistSpinner();
            const songs = await fetchAlbumSongs();
            if (songs.length === 0) return;
            playNow(songs);
        });

        overlay?.querySelector('[data-action="queue"]')?.addEventListener('click', async (e) => {
            e.stopPropagation();
            showPlaylistSpinner();
            const songs = await fetchAlbumSongs();
            addToQueueAction(songs);
        });

        overlay?.querySelector('[data-action="next"]')?.addEventListener('click', async (e) => {
            e.stopPropagation();
            showPlaylistSpinner();
            const songs = await fetchAlbumSongs();
            playNext(songs);
        });

        overlay?.querySelector('[data-action="smartdj"]')?.addEventListener('click', async (e) => {
            e.stopPropagation();
            showPlaylistSpinner();
            const songs = await fetchAlbumSongs();
            if (songs.length === 0) return;
            startSmartDjAction(songs, 'album-random');
        });
    }

    let _cardDragged = false;
    card.draggable = true;
    card.addEventListener('dragstart', (e) => {
        _cardDragged = true;
        e.dataTransfer.effectAllowed = 'copy';
        const json = JSON.stringify({ album: album.album });
        e.dataTransfer.setData('application/aria-album', json);
        e.dataTransfer.setData('text/plain', json); (window as any).__lastDragData = json;
    });
    card.addEventListener('dragend', () => { _cardDragged = false; });
    card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showContextMenu([
            { label: 'Play Now', icon: 'fas fa-play', action: async () => {
                showPlaylistSpinner();
                const songs = await fetchAlbumSongs();
                if (songs.length === 0) return;
                playNow(songs);
            }},
            { label: 'Add to Queue', icon: 'fas fa-list', action: async () => {
                showPlaylistSpinner();
                const songs = await fetchAlbumSongs();
                addToQueueAction(songs);
            }},
            { label: 'Play Next', icon: 'fas fa-forward-step', action: async () => {
                showPlaylistSpinner();
                const songs = await fetchAlbumSongs();
                playNext(songs);
            }},
            { label: 'Start Smart DJ', icon: 'fas fa-wand-magic-sparkles', action: async () => {
                showPlaylistSpinner();
                const songs = await fetchAlbumSongs();
                if (songs.length === 0) return;
                startSmartDjAction(songs, 'album-random');
            }},
            { separator: true },
            { label: 'Send to Burn Queue', icon: 'cd-icon', action: () => {
                sendToBurnQueue({ kind: 'album', album: album.album || '', artist: album.artist || '' });
            }},
        ], e.clientX, e.clientY);
    });

    card.addEventListener('click', () => {
        if (_cardDragged) { _cardDragged = false; return; }
        _savedScrollTop = _virtualGrid?.getScrollTop() || 0;
        _currentArtist = album.artist || '';
        _currentAlbum = album.album;
        _subView = 'album';
        const section = document.getElementById('section-albums');
        if (section) render(section);
    });

    // Search-match details: matched songs that caused this album to appear.
    if (match && match.length) {
        const matchEl = document.createElement('div');
        matchEl.className = 'album-search-match';
        for (const s of match) {
            const line = document.createElement('div');
            line.className = 'asm-item asm-song';
            line.textContent = '♪ ' + s.title;
            line.title = s.title;
            line.addEventListener('click', (e) => {
                e.stopPropagation();
                if (s.file_path) playNow([s]);
            });
            matchEl.appendChild(line);
        }
        card.appendChild(matchEl);
    }

    return card;
}

// ── View Toggle ──

function updateViewToggleButtons(host: HTMLElement) {
    const compactBtn = host.querySelector('#albums-view-compact');
    const detailedBtn = host.querySelector('#albums-view-detailed');
    if (!compactBtn || !detailedBtn) return;
    compactBtn.classList.toggle('active', _viewMode === 'compact');
    detailedBtn.classList.toggle('active', _viewMode === 'detailed');

    compactBtn.addEventListener('click', () => {
        _viewMode = 'compact';
        config.set('albums_view_mode', 'compact');
        const section = document.getElementById('section-albums');
        if (section) render(section);
    });
    detailedBtn.addEventListener('click', () => {
        _viewMode = 'detailed';
        config.set('albums_view_mode', 'detailed');
        const section = document.getElementById('section-albums');
        if (section) render(section);
    });
}

// ── Templates ──

const VIEW_TOGGLE = `
    <div style="display:flex; gap:4px;">
        <button class="view-toggle-btn" id="albums-view-compact" title="Compact View"><i class="fas fa-list"></i></button>
        <button class="view-toggle-btn active" id="albums-view-detailed" title="Detailed View"><i class="fas fa-grip"></i></button>
    </div>
`;

const TEMPLATE_WRAPPER = `
    <div id="albums-content-wrap" style="display:flex; flex-direction:column; min-height:100%; padding:24px 0;"></div>
`;

const GRID_TEMPLATE = `
    <div class="library-page-sticky library-page-sticky-flush">
        <div style="display:flex; align-items:center; gap:16px; margin-bottom:16px;">
            <h3 style="margin:0; font-size: calc(18px + var(--font-offset)); font-weight:600; color:var(--text-main);">Albums</h3>
            <div class="library-search-bar">
                <i class="fas fa-search"></i>
                <input type="text" id="album-search" placeholder="Search albums, artists, songs…">
            </div>
        </div>
        <div class="library-status-bar" style="margin:0; padding:4px 0 6px; border-bottom:1px solid var(--border); display:flex; justify-content:space-between; align-items:center;">
            <span id="album-count"></span>
            ${VIEW_TOGGLE}
        </div>
    </div>
    <div id="albums-grid" class="artist-grid"></div>
`;
