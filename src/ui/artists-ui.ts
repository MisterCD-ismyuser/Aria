import * as bridge from '../../bridge.js';
import * as config from '../../config.js';
import { showPlaylistSpinner } from '../../src/player/controls/library-mini.ts';
import { showContextMenu } from './context-menu.js';
import { sendToBurnQueue } from './burn-queue.ts';
import { VirtualGrid } from './virtual-grid.ts';
import { escHtml, formatDuration, localUrl } from './shared.js';
import { renderAlbumDetail, buildSongRow as buildSharedSongRow, SongRowCallbacks, buildContextMenuItems, setCurrentAlbumSongs } from './album-detail.js';
import {
    playNow,
    playNext,
    addToQueueAction,
    startSmartDjAction,
    mkQueueItem,
} from '../../src/player/queue-actions.ts';

let _subView = 'grid';
let _currentArtist = '';
let _currentAlbum = '';
let _allArtists: any[] = [];

let _viewMode = 'detailed';
let _savedScrollTop = 0;
let _gridScrollTop = 0;
let _virtualGrid: VirtualGrid | null = null;
let _artistEditAbort: AbortController | null = null;

/** Re-fetch the artist list and re-render the current view. Safe to call
 *  any time: if the bridge isn't ready or the section isn't visible,
 *  it no-ops. Returns immediately so the event handler stays responsive.
 *  Exposed via window.__refreshArtists so other modules (e.g. the
 *  library settings checkbox) can trigger an explicit refresh without
 *  going through the generic library-songs-changed event. */
export async function refreshArtists() {
    if (!bridge.isReady()) return;
    const section = document.getElementById('section-artists');
    if (!section) return;
    _allArtists = [];
    await loadAndRender(section);
    // If the currently-viewed artist was just filtered out (e.g. via
    // the collaboration toggle), snap back to the grid so the user
    // doesn't see a stale detail view.
    if (_subView !== 'grid' && _currentArtist) {
        const stillVisible = _allArtists.some((a: any) => a.artist === _currentArtist);
        if (!stillVisible) {
            _subView = 'grid';
            _currentArtist = '';
            _currentAlbum = '';
            _savedScrollTop = 0;
            _gridScrollTop = 0;
            render(section);
        }
    }
}

// Expose for cross-module refresh signals (see library-manager.js).
// Wrap so internal call signature is preserved.
(window as any).__refreshArtists = () => { refreshArtists(); };
    (window as any).__selectArtist = (name: string) => {
        _currentArtist = name;
        _subView = 'artist';
        const section = document.getElementById('section-artists');
        if (section) render(section);
    };

export function mountArtists() {
    _viewMode = config.get('artists_view_mode', 'detailed');
    const section = document.getElementById('section-artists');
    if (!section) return;

    // Re-populate after a library import/change (this page only loads once,
    // on first visit, so without this it stays empty until restart).
    document.addEventListener('library-songs-changed', () => {
        refreshArtists();
    });

    document.addEventListener('hover-controls-changed', () => {
        if (_subView === 'grid') render(section);
    });

    document.addEventListener('grid-layout-updated', () => {
        if (_subView === 'grid' && section.style.display !== 'none') _virtualGrid?.refresh();
    });

    // When the backend fetches an artist image, refresh the open artist
    // banner + grid entry so it doesn't stay on the album-cover placeholder.
    bridge.onPlayerEvent((event, payload) => {
        if (event !== 'artist_image_updated' || !payload) return;
        const artist = payload.artist;
        const imagePath = payload.image_path;
        if (!artist || !imagePath) return;
        // Keep the matching grid entry fresh so its card updates without
        // restart (normalized match: the backend may use a different casing
        // than the grid's display name).
        const entry = _allArtists.find((a: any) =>
            normalizeArtistKey(a.artist) === normalizeArtistKey(artist));
        if (entry) entry.image_path = imagePath;
        if (artist === _currentArtist && _subView === 'artist') {
            refreshArtistBanner(imagePath);
        }
    });

    if (bridge.isReady()) {
        loadAndRender(section);
    } else {
        document.addEventListener('bridge-ready', () => loadAndRender(section), { once: true });
    }
}

async function loadAndRender(section: HTMLElement) {
    if (_allArtists.length === 0) {
        try {
            const raw = bridge.getArtists();
            const json = (raw && typeof raw.then === 'function') ? await raw : raw;
            _allArtists = JSON.parse(json || '[]');
        } catch (_) { _allArtists = []; }
    }
    render(section);
}

/** Leave the artist/album detail sub-views back to the artists grid.
 *  Used by the active-nav "go to top" action. */
export function resetArtistsToGrid(): void {
    if (_subView === 'grid') return;
    _subView = 'grid';
    _currentArtist = '';
    _currentAlbum = '';
    _savedScrollTop = 0;
    _gridScrollTop = 0;
    const section = document.getElementById('section-artists');
    if (section) render(section);
}

function render(section: HTMLElement) {
    if (_virtualGrid) {
        if (_subView === 'grid') _gridScrollTop = _virtualGrid.getScrollTop();
        _virtualGrid.destroy();
        _virtualGrid = null;
    }
    section.innerHTML = TEMPLATE_WRAPPER;
    const wrap = section.querySelector('#artists-content-wrap');
    if (!wrap) return;

    if (_subView === 'artist' && _currentArtist) {        renderArtistDetail(wrap as HTMLElement);
    } else if (_subView === 'album' && _currentArtist && _currentAlbum) {
        const songRowCallbacks: SongRowCallbacks = {
            onClick: () => {}, // no-op: use double-click to play
            onDblClick: (song) => { if (song.file_path) playNow([song]); },
            onContextMenu: (song, x, y) => songContextMenu(song, x, y),
        };
        renderAlbumDetail({
            host: wrap as HTMLElement,
            currentArtist: _currentArtist,
            currentAlbum: _currentAlbum,
            onBack: () => {
                _subView = 'artist';
                const s = document.getElementById('section-artists');
                if (s) render(s);
            },
            songRowCallbacks,
        });
    } else {
        renderArtistGrid(wrap as HTMLElement);
    }
    if (_subView !== 'grid') {
        requestAnimationFrame(() => {
            const lc = document.getElementById('library-content');
            if (lc) lc.scrollTop = 0;
        });
    }
}

// ── View Toggle ──

async function renderArtistGrid(host: HTMLElement) {
    _subView = 'grid';
    host.innerHTML = GRID_TEMPLATE;
    host.style.paddingTop = '0';
    updateViewToggleButtons(host);

    const grid = host.querySelector('#artist-grid') as HTMLElement;
    if (!grid) return;
    grid.style.flex = '0 0 auto';
    grid.style.minHeight = '0';
    grid.style.overflow = 'visible';

    const searchInput = host.querySelector('#artist-search') as HTMLInputElement;
    if (searchInput) {
        let debounce: ReturnType<typeof setTimeout>;
        let searchToken = 0;
        searchInput.addEventListener('input', () => {
            clearTimeout(debounce);
            debounce = setTimeout(async () => {
                const q = searchInput.value.toLowerCase().trim();
                const countEl = host.querySelector('#artist-count');
                if (!q) {
                    renderVirtualArtistGrid(grid, _allArtists);
                    if (countEl) countEl.textContent = `${_allArtists.length} artist${_allArtists.length !== 1 ? 's' : ''}`;
                    return;
                }
                const token = ++searchToken;
                const matchMap = new Map<string, { albums: any[]; songs: any[] }>();
                try {
                    const raw = bridge.searchSongs(q);
                    const json = (raw && typeof raw.then === 'function') ? await raw : raw;
                    if (token !== searchToken) return;
                    const songs = JSON.parse(json || '[]') as any[];
                    for (const s of songs) {
                        if (!s.artist) continue;
                        const key = s.artist.toLowerCase();
                        let entry = matchMap.get(key);
                        if (!entry) { entry = { albums: [], songs: [] }; matchMap.set(key, entry); }
                        if ((s.title || '').toLowerCase().includes(q)) {
                            if (!entry.songs.some(x => x.id === s.id)) entry.songs.push(s);
                        }
                        if ((s.album || '').toLowerCase().includes(q)) {
                            if (!entry.albums.some(x => x.album === s.album)) entry.albums.push(s);
                        }
                    }
                } catch (_) {}

                const items = _allArtists.filter(a => {
                    const name = a.artist.toLowerCase();
                    if (name.includes(q)) return true;
                    return matchMap.has(name);
                }).map(a => ({ artist: a, match: matchMap.get(a.artist.toLowerCase()) }));
                if (_virtualGrid) {
                    _gridScrollTop = _virtualGrid.getScrollTop();
                    _virtualGrid.destroy();
                    _virtualGrid = null;
                }
                grid.scrollTop = 0;
                renderSearchArtistResults(grid, items);
                if (countEl) countEl.textContent = `${items.length} artist${items.length !== 1 ? 's' : ''}`;
            }, 200);
        });
    }

    renderVirtualArtistGrid(grid, _allArtists);

    const countEl = host.querySelector('#artist-count');
    if (countEl) countEl.textContent = `${_allArtists.length} artist${_allArtists.length !== 1 ? 's' : ''}`;

}

function renderVirtualArtistGrid(grid: HTMLElement, artists: any[]): void {
    _virtualGrid?.destroy();
    if (artists.length === 0) {
        _virtualGrid = null;
        grid.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:40px; color:var(--text-muted);">No artists found.</div>';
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
            for (let i = start; i < end; i++) row.appendChild(buildArtistCard(artists[i]));
        },
    });
    const virtualGrid = _virtualGrid;
    virtualGrid.setTotal(artists.length, false);
    if (_gridScrollTop > 0) {
        const scrollPos = _gridScrollTop;
        requestAnimationFrame(() => {
            if (_virtualGrid === virtualGrid) virtualGrid.setScrollTop(scrollPos);
        });
    }
}

function renderSearchArtistResults(grid: HTMLElement, items: { artist: any; match?: { albums: any[]; songs: any[] } }[]) {
    grid.innerHTML = '';
    if (items.length === 0) {
        grid.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:40px; color:var(--text-muted);">No artists found.</div>';
        return;
    }
    for (const it of items) {
        grid.appendChild(buildArtistCard(it.artist, it.match));
    }
}

function buildArtistCard(artist: any, match?: { albums: any[]; songs: any[] }): HTMLElement {
    // Search results always use the detailed card so the match list is visible.
    const isCompact = !match && _viewMode === 'compact';
    const showHover = config.get('hover_controls_cards', false);
    const card = document.createElement('div');
    card.className = isCompact ? 'compact-card' : 'artist-card';

    const imgSrc = artist.image_path
        ? localUrl(artist.image_path)
        : '';

    const overlayHtml = showHover
        ? `<div class="mp-card-overlay" style="display:none; position:absolute; inset:0; background:rgba(0,0,0,0.5); flex-direction:column; align-items:center; justify-content:center; gap:12px;"><button class="mp-play-now" title="Play Now" style="width:48px; height:48px; border-radius:50%; border:none; background:var(--accent); color:#fff; cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(22px + var(--font-offset)); transition:transform 0.15s, box-shadow 0.15s;"><i class="fas fa-play" style="margin-left:2px;"></i></button><div style="display:flex; gap:10px;"><button class="mp-card-btn" data-action="queue" title="Add to Queue" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:#fff; cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-list"></i></button><button class="mp-card-btn" data-action="next" title="Play Next" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:#fff; cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-forward-step"></i></button><button class="mp-card-btn" data-action="smartdj" title="Start Smart DJ" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:#fff; cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-wand-magic-sparkles"></i></button></div></div>`
        : '';

    if (isCompact) {
        card.innerHTML = `
            <div class="compact-cover" style="position:relative;">
                ${imgSrc ? `<img src="${imgSrc}" style="width:100%; height:100%; object-fit:cover;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><i class="fas fa-user" style="display:none; color:var(--text-muted); font-size: calc(16px + var(--font-offset));"></i>` : '<i class="fas fa-user" style="color:var(--text-muted); font-size: calc(16px + var(--font-offset));"></i>'}
                ${overlayHtml}
            </div>
            <div class="compact-info-stack">
                <div class="compact-name">${escHtml(artist.artist)}</div>
                <div class="compact-meta">${artist.album_count} album${artist.album_count !== 1 ? 's' : ''}</div>
            </div>
        `;
    } else {
        card.innerHTML = `
            <div class="artist-card-cover" style="position:relative;">
                ${imgSrc ? `<img src="${imgSrc}" style="width:100%; height:100%; object-fit:cover;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><i class="fas fa-user" style="display:none; color:var(--text-muted); font-size: calc(32px + var(--font-offset));"></i>` : '<i class="fas fa-user" style="color:var(--text-muted); font-size: calc(32px + var(--font-offset));"></i>'}
                ${overlayHtml}
            </div>
            <div class="artist-card-info">
                <div class="artist-card-name">${escHtml(artist.artist)}</div>
                <div class="artist-card-meta">${artist.album_count} album${artist.album_count !== 1 ? 's' : ''}</div>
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
            const songs = await fetchArtistSongs(artist.artist);
            if (songs.length === 0) return;
            playNow(songs);
        });

        overlay?.querySelector('[data-action="queue"]')?.addEventListener('click', async (e) => {
            e.stopPropagation();
            showPlaylistSpinner();
            const songs = await fetchArtistSongs(artist.artist);
            addToQueueAction(songs);
        });

        overlay?.querySelector('[data-action="next"]')?.addEventListener('click', async (e) => {
            e.stopPropagation();
            showPlaylistSpinner();
            const songs = await fetchArtistSongs(artist.artist);
            playNext(songs);
        });

        overlay?.querySelector('[data-action="smartdj"]')?.addEventListener('click', async (e) => {
            e.stopPropagation();
            showPlaylistSpinner();
            const songs = await fetchArtistSongs(artist.artist);
            if (songs.length === 0) return;
            startSmartDjAction(songs, 'artist-top20');
        });
    }

    let _cardDragged = false;
    card.draggable = true;
    card.addEventListener('dragstart', (e) => {
        _cardDragged = true;
        e.dataTransfer.effectAllowed = 'copy';
        const json = JSON.stringify({ artist: artist.artist });
        e.dataTransfer.setData('application/aria-artist', json);
        e.dataTransfer.setData('text/plain', json);
        (window as any).__lastDragData = json;
    });
    card.addEventListener('dragend', () => { _cardDragged = false; });
    card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showContextMenu([
            { label: 'Play Now', icon: 'fas fa-play', action: async () => {
                showPlaylistSpinner();
                const songs = await fetchArtistSongs(artist.artist);
                if (songs.length === 0) return;
                playNow(songs);
            }},
            { label: 'Add to Queue', icon: 'fas fa-list', action: async () => {
                showPlaylistSpinner();
                const songs = await fetchArtistSongs(artist.artist);
                addToQueueAction(songs);
            }},
            { label: 'Play Next', icon: 'fas fa-forward-step', action: async () => {
                showPlaylistSpinner();
                const songs = await fetchArtistSongs(artist.artist);
                playNext(songs);
            }},
            { label: 'Start Smart DJ', icon: 'fas fa-wand-magic-sparkles', action: async () => {
                showPlaylistSpinner();
                const songs = await fetchArtistSongs(artist.artist);
                if (songs.length === 0) return;
                startSmartDjAction(songs, 'artist-top20');
            }},
            { separator: true },
            { label: 'Send to Burn Queue', icon: 'cd-icon', action: () => {
                sendToBurnQueue({ kind: 'artist', artist: artist.artist || '' });
            }},
        ], e.clientX, e.clientY);
    });

    card.addEventListener('click', () => {
        if (_cardDragged) { _cardDragged = false; return; }
        _gridScrollTop = _virtualGrid?.getScrollTop() || 0;
        _currentArtist = artist.artist;
        _subView = 'artist';
        const section = document.getElementById('section-artists');
        if (section) render(section);
    });

    // Search-match details: the matched albums/songs that caused this artist
    // to appear in a search result. Clicking an album opens it; a song plays it.
    if (match && ((match.albums && match.albums.length) || (match.songs && match.songs.length))) {
        const matchEl = document.createElement('div');
        matchEl.className = 'artist-search-match';
        if (match.albums && match.albums.length) {
            for (const s of match.albums) {
                const line = document.createElement('div');
                line.className = 'asm-item asm-album';
                line.textContent = '💿 ' + s.album;
                line.title = s.album;
                line.addEventListener('click', (e) => {
                    e.stopPropagation();
                    _currentArtist = s.artist;
                    _currentAlbum = s.album;
                    _subView = 'album';
                    const sec = document.getElementById('section-artists');
                    if (sec) render(sec);
                });
                matchEl.appendChild(line);
            }
        }
        if (match.songs && match.songs.length) {
            for (const s of match.songs) {
                const line = document.createElement('div');
                line.className = 'asm-item asm-song';
                line.textContent = '♪ ' + s.title;
                line.title = `${s.title} - ${s.artist || ''}`;
                line.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (s.file_path) playNow([s]);
                });
                matchEl.appendChild(line);
            }
        }
        card.appendChild(matchEl);
    }

    return card;
}

// ── Artist Detail View ──

/** Normalize artist name for comparison - mirrors Python _normalize_artist_key */
function normalizeArtistKey(artist: string): string {
    let s = (artist || '').trim().toLowerCase();
    for (const sep of [';', ' feat. ', ' ft. ', ' featuring ', ' & ', ' vs. ', ' VS ', ' / ']) {
        const idx = s.indexOf(sep);
        if (idx !== -1) s = s.substring(0, idx);
    }
    if (s.includes(',')) {
        const idx = s.indexOf(',');
        if (idx !== -1) s = s.substring(0, idx);
    }
    for (const sep of [' \u2014 ', ' - ', '- ']) {
        const idx = s.indexOf(sep);
        if (idx !== -1) s = s.substring(0, idx);
    }
    const asIdx = s.indexOf(' as ');
    if (asIdx !== -1) s = s.substring(0, asIdx);
    return s.trim();
}

async function fetchArtistSongs(artistName: string): Promise<any[]> {
    try {
        const raw = bridge.getLibrary();
        const json = (raw && typeof raw.then === 'function') ? await raw : raw;
        const songs = JSON.parse(json || '[]');
        return songs.filter((s: any) => normalizeArtistKey(s.artist) === normalizeArtistKey(artistName));
    } catch (_) { return []; }
}

async function renderArtistDetail(host: HTMLElement) {
    host.innerHTML = ARTIST_DETAIL_TEMPLATE;
    const bannerName = host.querySelector('#artist-banner-name');
    if (bannerName) bannerName.textContent = _currentArtist;
    const banner = host.querySelector('#artist-banner') as HTMLElement;
    const bioText = host.querySelector('#artist-bio-text');
    const bioSrc = host.querySelector('#artist-bio-source');
    const topSongsList = host.querySelector('#artist-top-songs');
    const albumGrid = host.querySelector('#artist-album-grid');
    const albumCount = host.querySelector('#artist-album-count');

    updateViewToggleButtons(host);

    // Fetch bio + image in background
    let imageUrl = '';
    try {
        const raw = bridge.getArtistImage(_currentArtist);
        const json = (raw && typeof raw.then === 'function') ? await raw : raw;
        const data = JSON.parse(json || '{}');
        imageUrl = data.image_path || '';
    } catch (_) {}

    // Fallback: album cover from the grid data if no artist image found
    if (!imageUrl) {
        const artistEntry = _allArtists.find((a: any) => a.artist === _currentArtist);
        if (artistEntry && artistEntry.image_path) {
            imageUrl = artistEntry.image_path;
        }
    }

    // Keep the grid card in sync when the image was fetched automatically
    // (first visit). The grid re-renders from _allArtists, so updating the
    // entry here makes the card show the new image without an app restart.
    if (imageUrl) {
        updateArtistInGrid(imageUrl);
    }

    try {
        const raw = bridge.getArtistBio(_currentArtist);
        const json = (raw && typeof raw.then === 'function') ? await raw : raw;
        const data = JSON.parse(json || '{}');
        if (data.annotation && bioText) {
            const div = document.createElement('div');
            div.textContent = data.annotation;
            bioText.innerHTML = div.innerHTML;
        }
        if (bioSrc) bioSrc.textContent = data.source || '';
    } catch (_) {}

    // Artist image as full-width banner background
    if (banner && imageUrl) {
        const src = localUrl(imageUrl);
        banner.style.backgroundImage = `url("${src}")`;
    }

    // Top 5 songs
    if (topSongsList) {
        try {
            const raw = bridge.getTopSongsByArtist(_currentArtist, config.get('top_songs_count', 5));
            const json = (raw && typeof raw.then === 'function') ? await raw : raw;
            const songs = JSON.parse(json || '[]');
            if (songs.length > 0) {
                // Store for multi-select context menu
                setCurrentAlbumSongs(songs);
                topSongsList.innerHTML = '';
                const songIds = songs.map((s: any) => s.id || 0);
                songs.forEach((song: any, i: number) => {
                    topSongsList.appendChild(buildSharedSongRow(song, i + 1, {
                        onClick: () => {}, // no-op: use play button or double-click
                        onDblClick: (s: any) => {
                            if (!s.file_path) return;
                            playNow([s]);
                        },
                        onContextMenu: (song: any, x: number, y: number) => {
                            showContextMenu(buildContextMenuItems(song), x, y);
                        },
                    }, songIds));
                });

                // Populate genre tags from all songs
                const genresEl = host.querySelector('#artist-genres');
                if (genresEl) {
                    const genreSet = new Set<string>();
                    for (const s of songs) {
                        if (s.genre) {
                            for (const g of s.genre.split(',')) {
                                const trimmed = g.trim();
                                if (trimmed) genreSet.add(trimmed);
                            }
                        }
                    }
                    if (genreSet.size > 0) {
                        genresEl.innerHTML = Array.from(genreSet).map(g =>
                            `<span style="display:inline-block; padding:3px 10px; border-radius:12px; font-size:calc(12px + var(--font-offset)); color:rgba(255,255,255,0.9); background:rgba(255,255,255,0.15); cursor:pointer; border:1px solid rgba(255,255,255,0.2); text-shadow:var(--text-shadow);" class="genre-link" onclick="event.stopPropagation(); navigateToTracks('${escHtml(g)}')">${escHtml(g)}</span>`
                        ).join('');
                    }
                }
            } else {
                topSongsList.innerHTML = '<div style="color:var(--text-muted); padding:12px;">No plays yet</div>';
            }
        } catch (e) {
            if (topSongsList) topSongsList.innerHTML = '<div style="color:var(--text-muted); padding:12px;">No plays yet</div>';
        }
    }

    // Albums
    if (albumGrid && albumCount) {
        try {
            const raw = bridge.getAlbumsByArtist(_currentArtist);
            const json = (raw && typeof raw.then === 'function') ? await raw : raw;
            const albums = JSON.parse(json || '[]');
            albumCount.textContent = `${albums.length} album${albums.length !== 1 ? 's' : ''}`;
            if (albums.length === 0) {
                albumGrid.innerHTML = '<div style="grid-column:1/-1; padding:20px; color:var(--text-muted);">No albums found</div>';
            } else {
                albumGrid.innerHTML = '';
                for (const alb of albums) {
                    albumGrid.appendChild(buildAlbumCard(alb));
                }
            }
        } catch (_) {}
    }

    // Back button
    const backBtn = host.querySelector('#artist-back');
    if (backBtn) {
        backBtn.addEventListener('click', () => {
            _subView = 'grid';
            const section = document.getElementById('section-artists');
            if (section) render(section);
        });
    }

    // Action buttons - fetch all songs by this artist
    const artistSongs = await fetchArtistSongs(_currentArtist);

    const playNowBtn = host.querySelector('#artist-play-now');
    if (playNowBtn && artistSongs.length > 0) {
        playNowBtn.addEventListener('click', async () => {
            showPlaylistSpinner();
            await fetchArtistSongs(_currentArtist);
            playNow(artistSongs);
        });
    }

    const playNextBtn = host.querySelector('#artist-play-next');
    if (playNextBtn && artistSongs.length > 0) {
        playNextBtn.addEventListener('click', async () => {
            showPlaylistSpinner();
            await fetchArtistSongs(_currentArtist);
            playNext(artistSongs);
        });
    }

    const addQueueBtn = host.querySelector('#artist-add-queue');
    if (addQueueBtn && artistSongs.length > 0) {
        addQueueBtn.addEventListener('click', async () => {
            showPlaylistSpinner();
            await fetchArtistSongs(_currentArtist);
            addToQueueAction(artistSongs);
        });
    }

    const smartDjBtn = host.querySelector('#artist-smart-dj');
    if (smartDjBtn && artistSongs.length > 0) {
        smartDjBtn.addEventListener('click', async () => {
            showPlaylistSpinner();
            await fetchArtistSongs(_currentArtist);
            startSmartDjAction(artistSongs, 'artist-top20');
        });
    }

    // Edit button - opens artist edit modal
    wireArtistEditModal(host);
}

function wireArtistEditModal(host: HTMLElement) {
    const editBtn = host.querySelector('#artist-edit-btn');
    if (!editBtn) return;

    _artistEditAbort?.abort();
    const editAc = new AbortController();
    _artistEditAbort = editAc;
    const editOpts = { signal: editAc.signal };

    let _editImagePath = '';

    editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        _editImagePath = '';
        openEditModal();
    });

    function openEditModal() {
        const modal = document.getElementById('artist-edit-modal') as HTMLElement;
        if (!modal) return;

        // Pre-fill image preview from current banner background. Reset it
        // first so an artist without an image never inherits the preview
        // from the previously visited artist.
        const banner = host.querySelector('#artist-banner') as HTMLElement;
        const preview = modal.querySelector('#artist-edit-preview') as HTMLElement;
        const img = modal.querySelector('#artist-edit-img') as HTMLImageElement;
        const placeholder = preview?.querySelector('.fa-user') as HTMLElement;
        _editImagePath = '';
        if (img && preview) {
            const bg = banner ? banner.style.backgroundImage : '';
            const urlMatch = bg && bg !== 'none' ? bg.match(/url\("(.+)"\)/) : null;
            if (urlMatch) {
                img.src = urlMatch[1];
                img.style.display = '';
                if (placeholder) placeholder.style.display = 'none';
                _editImagePath = decodeURI(urlMatch[1].replace('/local/', ''));
            } else {
                img.removeAttribute('src');
                img.style.display = 'none';
                if (placeholder) placeholder.style.display = '';
            }
        }

        // Pre-fill bio
        const bioTextarea = modal.querySelector('#artist-edit-bio') as HTMLTextAreaElement;
        if (bioTextarea) {
            const currentBio = host.querySelector('#artist-bio-text')?.textContent || '';
            bioTextarea.value = currentBio;
        }

        // Show source
        const sourceEl = modal.querySelector('#artist-edit-source');
        if (sourceEl) {
            sourceEl.textContent = 'Source: ' + (host.querySelector('#artist-bio-source')?.textContent || 'unknown');
        }

        modal.style.display = 'flex';
    }

    function updateEditPreview(imagePath: string) {
        if (!imagePath) return;
        _editImagePath = imagePath;
        const modal = document.getElementById('artist-edit-modal');
        if (!modal) return;
        const img = (modal as HTMLElement).querySelector('#artist-edit-img') as HTMLImageElement;
        const preview = (modal as HTMLElement).querySelector('#artist-edit-preview') as HTMLElement;
        if (img && preview) {
            const src = localUrl(imagePath);
            img.src = src;
            img.style.display = '';
            const placeholder = preview.querySelector('.fa-user') as HTMLElement;
            if (placeholder) placeholder.style.display = 'none';
        }
    }

    // Close
    document.getElementById('artist-edit-close')?.addEventListener('click', () => {
        (document.getElementById('artist-edit-modal') as HTMLElement).style.display = 'none';
    }, editOpts);
    document.getElementById('artist-edit-cancel')?.addEventListener('click', () => {
        (document.getElementById('artist-edit-modal') as HTMLElement).style.display = 'none';
    }, editOpts);
    const editModalEl = document.getElementById('artist-edit-modal');
    if (editModalEl) {
        let clickedOut = false;
        editModalEl.addEventListener('mousedown', function(e) { if (e.target === editModalEl) clickedOut = true; }, editOpts);
        editModalEl.addEventListener('mouseup', function(e) {
            if (e.target === editModalEl && clickedOut) { (editModalEl as HTMLElement).style.display = 'none'; }
            clickedOut = false;
        }, editOpts);
    }

    // Search Online for Image - helper
    async function doArtistImageSearch(query: string) {
        const searchModal = document.getElementById('cover-search-modal') as HTMLElement;
        const searchInput = document.getElementById('cover-search-input') as HTMLInputElement;
        const resultsGrid = document.getElementById('cover-search-results');
        if (!searchModal || !searchInput || !resultsGrid) return;

        searchModal.style.zIndex = '600';
        searchModal.style.display = 'flex';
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
                    `<div class="cover-search-item" data-url="${r.url}" data-thumb="${r.thumbnail || r.url}"><img src="${r.thumbnail || r.url}" alt=""></div>`
                ).join('');
                setTimeout(() => wireCoverSearchForArtist(), 100);
            }
        } catch (_) {
            resultsGrid.innerHTML = '<div style="grid-column:1/-1; padding:20px; text-align:center; color:var(--text-muted);">Search failed</div>';
        }
    }

    // Open search modal from the "Search Online" button
    document.getElementById('artist-edit-search-img')?.addEventListener('click', () => {
        doArtistImageSearch(`${_currentArtist} band`);
    }, editOpts);

    // Re-search when the search button / Enter key is used
    document.getElementById('cover-search-btn')?.addEventListener('click', () => {
        if ((window as any)._playlistCoverSearchActive) return;
        const input = document.getElementById('cover-search-input') as HTMLInputElement;
        if (input?.value.trim()) doArtistImageSearch(input.value.trim());
    }, editOpts);
    document.getElementById('cover-search-input')?.addEventListener('keydown', (e) => {
        if ((window as any)._playlistCoverSearchActive) return;
        if ((e as KeyboardEvent).key === 'Enter') {
            (document.getElementById('cover-search-btn') as HTMLButtonElement)?.click();
        }
    }, editOpts);

    // Close search modal
    const searchModalEl = document.getElementById('cover-search-modal');
    document.getElementById('cover-search-close')?.addEventListener('click', () => {
        if (searchModalEl) searchModalEl.style.display = 'none';
    }, editOpts);
    if (searchModalEl) {
        let clickedOut = false;
        searchModalEl.addEventListener('mousedown', function(e) { if (e.target === searchModalEl) clickedOut = true; }, editOpts);
        searchModalEl.addEventListener('mouseup', function(e) {
            if (e.target === searchModalEl && clickedOut) { searchModalEl.style.display = 'none'; }
            clickedOut = false;
        }, editOpts);
    }

    // Browse Local
    document.getElementById('artist-edit-browse-img')?.addEventListener('click', async () => {
        try {
            const pathVal: any = bridge.pickArtistImage();
            const path = pathVal && typeof pathVal.then === 'function' ? await pathVal : pathVal;
            if (path) {
                const result: any = bridge.setArtistData(_currentArtist, path, '');
                const raw = result && typeof result.then === 'function' ? await result : result;
                const data = JSON.parse(raw || '{}');
                updateEditPreview(data.image_path);
                updateArtistInGrid(data.image_path);
            }
        } catch (_) {}
    }, editOpts);
    document.getElementById('artist-edit-download')?.addEventListener('click', async () => {
        const urlInput = document.getElementById('artist-edit-url') as HTMLInputElement;
        if (!urlInput || !urlInput.value.trim()) return;
        try {
            const result: any = bridge.setArtistData(_currentArtist, urlInput.value.trim(), '');
            const raw = result && typeof result.then === 'function' ? await result : result;
            const data = JSON.parse(raw || '{}');
            updateEditPreview(data.image_path);
            updateArtistInGrid(data.image_path);
            urlInput.value = '';
        } catch (_) {}
    }, editOpts);

    // Wikipedia search
    document.getElementById('artist-edit-wiki-btn')?.addEventListener('click', async () => {
        const searchInput = document.getElementById('artist-edit-wiki-search') as HTMLInputElement;
        const resultsDiv = document.getElementById('artist-edit-wiki-results') as HTMLElement;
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
                <div class="wiki-result-item" data-url="${encodeURI(urls[i])}" data-title="${title.replace(/"/g, '&quot;')}" style="padding:8px 10px; border-radius:4px; cursor:pointer; margin-bottom:2px; transition:background 0.1s;"
                     onmouseenter="this.style.background='var(--bg-panel-hover)'" onmouseleave="this.style.background='transparent'">
                    <div style="font-size: calc(13px + var(--font-offset)); font-weight:600; color:var(--accent);">${title}</div>
                    <div style="font-size: calc(11px + var(--font-offset)); color:var(--text-muted); margin-top:2px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${snippets[i] || ''}</div>
                </div>
            `).join('');
            wireWikiResults();
        } catch (_) {
            resultsDiv.innerHTML = '<div style="color:var(--text-muted); padding:8px;">Search failed</div>';
        }
    }, editOpts);

    function wireWikiResults() {
        const resultsDiv = document.getElementById('artist-edit-wiki-results');
        if (!resultsDiv) return;
        resultsDiv.querySelectorAll('.wiki-result-item').forEach(item => {
            item.addEventListener('click', async () => {
                const title = item.getAttribute('data-title');
                if (!title) return;
                // Fetch full summary from Wikipedia REST API
                resultsDiv.innerHTML = '<div style="color:var(--text-muted); padding:8px;">Loading...</div>';
                try {
                    const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`;
                    const resp = await fetch(url);
                    if (!resp.ok) throw new Error('Not found');
                    const pageData = await resp.json();
                    const extract = pageData.extract || '';
                    const bioTextarea = document.getElementById('artist-edit-bio') as HTMLTextAreaElement;
                    if (bioTextarea) bioTextarea.value = extract;
                    const sourceEl = document.getElementById('artist-edit-source');
                    if (sourceEl) sourceEl.textContent = 'Source: Wikipedia';
                    resultsDiv.innerHTML = `<div style="font-size: calc(12px + var(--font-offset)); color:var(--accent); padding:8px;">✓ Description loaded from "${title}"</div>`;
                } catch (_) {
                    resultsDiv.innerHTML = '<div style="color:var(--text-muted); padding:8px;">Failed to load description</div>';
                }
            });
        });
    }

    // Save
    document.getElementById('artist-edit-save')?.addEventListener('click', async () => {
        const bioText = (document.getElementById('artist-edit-bio') as HTMLTextAreaElement).value.trim();
        try {
            const result: any = bridge.setArtistData(_currentArtist, _editImagePath, bioText);
            const raw = result && typeof result.then === 'function' ? await result : result;
            const data = JSON.parse(raw || '{}');
            // Refresh detail banner + grid cards
            if (data.image_path) {
                refreshArtistBanner(data.image_path);
                updateArtistInGrid(data.image_path);
            }
            // Refresh bio in detail view
            const bioEl = host.querySelector('#artist-bio-text');
            if (bioEl && bioText) {
                const div = document.createElement('div');
                div.textContent = bioText;
                bioEl.innerHTML = div.innerHTML;
            }
            const srcEl = host.querySelector('#artist-bio-source');
            if (srcEl) srcEl.textContent = 'custom';
            (document.getElementById('artist-edit-modal') as HTMLElement).style.display = 'none';
        } catch (_) {}
    }, editOpts);
}

function refreshArtistBanner(imagePath: string) {
    if (!imagePath) return;
    const banner = document.getElementById('artist-banner') as HTMLElement;
    if (banner) {
        const src = localUrl(imagePath);
        banner.style.backgroundImage = `url("${src}")`;
    }
}

function updateArtistInGrid(imagePath: string) {
    if (!imagePath) return;
    const entry = _allArtists.find((a: any) => a.artist === _currentArtist);
    if (entry) entry.image_path = imagePath;
}

function wireCoverSearchForArtist() {
    const results = document.getElementById('cover-search-results');
    if (!results) return;
    results.querySelectorAll('.cover-search-item').forEach(item => {
        delete (item as any)._artistWired;
    });
    results.querySelectorAll('.cover-search-item').forEach(item => {
        const url = item.getAttribute('data-url');
        if (!url || (item as any)._artistWired) return;
        const thumb = item.getAttribute('data-thumb') || '';
        (item as any)._artistWired = true;
        item.addEventListener('click', (e) => {
            e.stopPropagation();
            e.stopImmediatePropagation();
            (async () => {
                let result: any = bridge.setArtistData(_currentArtist, url, '');
                let raw = result && typeof result.then === 'function' ? await result : result;
                let data = JSON.parse(raw || '{}');
                // Some search hits (notably Facebook) return an HTML page for
                // the full-size URL while their thumbnail is a real image.
                if (!data.image_path && thumb && thumb !== url) {
                    result = bridge.setArtistData(_currentArtist, thumb, '');
                    raw = result && typeof result.then === 'function' ? await result : result;
                    data = JSON.parse(raw || '{}');
                }
                if (data.image_path) {
                    refreshArtistBanner(data.image_path);
                    updateArtistInGrid(data.image_path);
                    // Update the edit modal preview too
                    const modal = document.getElementById('artist-edit-modal');
                    if (modal && modal.style.display !== 'none') {
                        const img = (modal as HTMLElement).querySelector('#artist-edit-img') as HTMLImageElement;
                        const preview = (modal as HTMLElement).querySelector('#artist-edit-preview') as HTMLElement;
                        if (img && preview) {
                            const src = localUrl(data.image_path);
                            img.src = src;
                            img.style.display = '';
                            const placeholder = preview.querySelector('.fa-user') as HTMLElement;
                            if (placeholder) placeholder.style.display = 'none';
                        }
                    }
                }
                const coverModal = document.getElementById('cover-search-modal') as HTMLElement;
                if (coverModal) coverModal.style.display = 'none';
            })();
        });
    });
}

const ALBUM_OVERLAY_HTML = `
    <div class="mp-card-overlay" style="display:none; position:absolute; inset:0; background:rgba(0,0,0,0.5); flex-direction:column; align-items:center; justify-content:center; gap:12px;">
        <button class="mp-play-now" title="Play Album" style="width:48px; height:48px; border-radius:50%; border:none; background:var(--accent); color:#fff; cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(22px + var(--font-offset)); transition:transform 0.15s, box-shadow 0.15s;"><i class="fas fa-play" style="margin-left:2px;"></i></button>
        <div style="display:flex; gap:10px;">
            <button class="mp-card-btn" data-action="queue" title="Add to Queue" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:#fff; cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-list"></i></button>
            <button class="mp-card-btn" data-action="next" title="Play Next" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:#fff; cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-forward-step"></i></button>
            <button class="mp-card-btn" data-action="smartdj" title="Start Smart DJ" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:#fff; cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-wand-magic-sparkles"></i></button>
        </div>
    </div>`;

function buildAlbumCard(album: any): HTMLElement {
    const isCompact = _viewMode === 'compact';
    const coverSrc = album.cover_art_path && album.cover_art_path !== 'not-found'
        ? localUrl(album.cover_art_path)
        : '';
    const yearStr = album.year ? String(album.year) : '';
    const songCount = album.song_count || 0;

    const card = document.createElement('div');
    card.className = isCompact ? 'compact-card' : 'album-card';

    if (isCompact) {
        card.innerHTML = `
            <div class="compact-cover" style="position:relative;">
                ${coverSrc ? `<img src="${coverSrc}" style="width:100%; height:100%; object-fit:cover;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><i class="cd-icon" style="display:none; color:var(--text-muted);"></i>` : '<i class="cd-icon" style="color:var(--text-muted);"></i>'}
                ${ALBUM_OVERLAY_HTML}
            </div>
            <div class="compact-info-stack">
                <span class="compact-name">${escHtml(album.album)}</span>
                <span class="compact-meta">${yearStr ? yearStr + ' · ' : ''}${songCount} song${songCount !== 1 ? 's' : ''}</span>
            </div>
        `;
    } else {
        card.innerHTML = `
            <div class="album-card-cover" style="position:relative;">
                ${coverSrc ? `<img src="${coverSrc}" style="width:100%; height:100%; object-fit:cover;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><i class="cd-icon" style="display:none; color:var(--text-muted);"></i>` : '<i class="cd-icon" style="color:var(--text-muted);"></i>'}
                ${ALBUM_OVERLAY_HTML}
            </div>
            <div class="album-card-info">
                <div class="album-card-name">${escHtml(album.album)}</div>
                <div class="album-card-meta">${yearStr ? yearStr + ' · ' : ''}${songCount} song${songCount !== 1 ? 's' : ''}</div>
            </div>
        `;
    }

    const overlay = card.querySelector('.mp-card-overlay') as HTMLElement;
    if (overlay) {
        card.addEventListener('mouseenter', () => { overlay.style.display = 'flex'; });
        card.addEventListener('mouseleave', () => { overlay.style.display = 'none'; });

        overlay.querySelector('.mp-play-now')?.addEventListener('click', async (e) => {
            e.stopPropagation();
            const songs: any[] = await fetchAlbumSongs(album.album);
            if (songs.length === 0) return;
            playNow(songs);
        });

        overlay.querySelector('[data-action="queue"]')?.addEventListener('click', async (e) => {
            e.stopPropagation();
            const songs: any[] = await fetchAlbumSongs(album.album);
            addToQueueAction(songs);
        });

        overlay.querySelector('[data-action="next"]')?.addEventListener('click', async (e) => {
            e.stopPropagation();
            const songs: any[] = await fetchAlbumSongs(album.album);
            playNext(songs);
        });

        overlay.querySelector('[data-action="smartdj"]')?.addEventListener('click', async (e) => {
            e.stopPropagation();
            const songs: any[] = await fetchAlbumSongs(album.album);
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
        e.dataTransfer.setData('text/plain', json);
        (window as any).__lastDragData = json;
    });
    card.addEventListener('dragend', () => { _cardDragged = false; });
    card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showContextMenu([
            { label: 'Play Now', icon: 'fas fa-play', action: async () => {
                showPlaylistSpinner();
                const songs = await fetchAlbumSongs(album.album);
                if (songs.length === 0) return;
                playNow(songs);
            }},
            { label: 'Add to Queue', icon: 'fas fa-list', action: async () => {
                showPlaylistSpinner();
                const songs = await fetchAlbumSongs(album.album);
                addToQueueAction(songs);
            }},
            { label: 'Play Next', icon: 'fas fa-forward-step', action: async () => {
                showPlaylistSpinner();
                const songs = await fetchAlbumSongs(album.album);
                playNext(songs);
            }},
            { label: 'Start Smart DJ', icon: 'fas fa-wand-magic-sparkles', action: async () => {
                showPlaylistSpinner();
                const songs = await fetchAlbumSongs(album.album);
                if (songs.length === 0) return;
                startSmartDjAction(songs, 'album-random');
            }},
            { separator: true },
            { label: 'Send to Burn Queue', icon: 'cd-icon', action: () => {
                sendToBurnQueue({ kind: 'album', album: album.album || '', artist: album.artist || _currentArtist || '' });
            }},
        ], e.clientX, e.clientY);
    });

    card.addEventListener('click', () => {
        if (_cardDragged) { _cardDragged = false; return; }
        const lc = document.getElementById('library-content');
        _savedScrollTop = lc?.scrollTop || 0;
        _currentAlbum = album.album;
        _subView = 'album';
        const section = document.getElementById('section-artists');
        if (section) render(section);
    });

    return card;
}

async function fetchAlbumSongs(albumName: string): Promise<any[]> {
    try {
        const raw = bridge.getSongsByAlbum(albumName);
        const json = (raw && typeof raw.then === 'function') ? await raw : raw;
        return JSON.parse(json || '[]');
    } catch (_) {
        return [];
    }
}

// ── Album Detail View ──

function songContextMenu(song: any, x: number, y: number) {
    if (!song.file_path) return;
    showContextMenu(buildContextMenuItems(song), x, y);
}

// ── View Toggle ──

function updateViewToggleButtons(host: HTMLElement) {
    const compactBtn = host.querySelector('#artists-view-compact');
    const detailedBtn = host.querySelector('#artists-view-detailed');
    if (!compactBtn || !detailedBtn) return;
    compactBtn.classList.toggle('active', _viewMode === 'compact');
    detailedBtn.classList.toggle('active', _viewMode === 'detailed');

    compactBtn.addEventListener('click', () => {
        _viewMode = 'compact';
        config.set('artists_view_mode', 'compact');
        const section = document.getElementById('section-artists');
        if (section) render(section);
    });
    detailedBtn.addEventListener('click', () => {
        _viewMode = 'detailed';
        config.set('artists_view_mode', 'detailed');
        const section = document.getElementById('section-artists');
        if (section) render(section);
    });
}

// ── Templates ──

const TEMPLATE_WRAPPER = `
    <div id="artists-content-wrap" style="display:flex; flex-direction:column; min-height:100%; padding:24px 0;"></div>
`;

const VIEW_TOGGLE = `
    <div style="display:flex; gap:4px;">
        <button class="view-toggle-btn" id="artists-view-compact" title="Compact View"><i class="fas fa-list"></i></button>
        <button class="view-toggle-btn active" id="artists-view-detailed" title="Detailed View"><i class="fas fa-grip"></i></button>
    </div>
`;

const GRID_TEMPLATE = `
    <div class="library-page-sticky library-page-sticky-flush">
        <div style="display:flex; align-items:center; gap:16px; margin-bottom:16px;">
            <h3 style="margin:0; font-size: calc(18px + var(--font-offset)); font-weight:600; color:var(--text-main);">Artists</h3>
            <div class="library-search-bar">
                <i class="fas fa-search"></i>
                <input type="text" id="artist-search" placeholder="Search artists, albums, songs…">
            </div>
        </div>
        <div class="library-status-bar" style="margin:0; padding:4px 0 6px; border-bottom:1px solid var(--border); display:flex; justify-content:space-between; align-items:center;">
            <span id="artist-count"></span>
            ${VIEW_TOGGLE}
        </div>
    </div>
    <div id="artist-grid" class="artist-grid"></div>
`;

const ARTIST_DETAIL_TEMPLATE = `
    <button id="artist-back" style="background:none; border:none; color:var(--accent); cursor:pointer; font-size: calc(15px + var(--font-offset)); padding:0; margin-bottom:-28px; align-self:flex-start; display:flex; align-items:center; gap:4px; position:relative; z-index:2; text-shadow: var(--text-shadow);">
        <i class="fas fa-chevron-left"></i> All Artists
    </button>

    <div id="artist-banner" style="position:relative; margin:-24px -32px 16px -32px; aspect-ratio:3/1; min-height:300px; max-height:400px; flex-shrink:0; background-size:cover; background-position:center; background-color:var(--bg-dark); display:flex; align-items:flex-end;">
        <button id="artist-edit-btn" style="position:absolute; top:16px; right:48px; z-index:2; width:32px; height:32px; border-radius:6px; background:rgba(0,0,0,0.5); border:1px solid rgba(255,255,255,0.2); color:rgba(255,255,255,0.8); cursor:pointer; font-size: calc(14px + var(--font-offset)); display:flex; align-items:center; justify-content:center; backdrop-filter:blur(4px);"><i class="fas fa-pen"></i></button>
        <div class="artist-banner-overlay" style="position:absolute; inset:0; background:linear-gradient(to top, rgba(0,0,0,0.8) 0%, rgba(0,0,0,0.15) 100%); pointer-events:none;"></div>
        <div style="position:relative; z-index:1; padding:32px 48px; width:100%;">
            <div id="artist-banner-name" style="font-size: calc(36px + var(--font-offset)); font-weight:800; color:#fff; text-shadow:var(--text-shadow); margin-bottom:8px;"></div>
            <div id="artist-bio-text" style="font-size: calc(14px + var(--font-offset)); color:rgba(255,255,255,0.85); line-height:1.5; max-height:80px; overflow:hidden; margin-top:8px; text-shadow:var(--text-shadow);"></div>
            <div id="artist-bio-source" style="font-size: calc(11px + var(--font-offset)); color:rgba(255,255,255,0.5); margin-top:6px; text-shadow:var(--text-shadow);"></div>
            <div id="artist-genres" style="display:flex; gap:6px; margin-top:8px; flex-wrap:wrap;"></div>
        </div>
    </div>

    <div style="display:flex; gap:8px; margin-bottom:24px;">
        <button id="artist-play-now" style="display:flex; align-items:center; gap:6px; padding:8px 18px; background:var(--accent); border:0; border-radius:6px; color:#fff; cursor:pointer; font-size: calc(14px + var(--font-offset)); font-weight:500; font-family:inherit;">
            <i class="fas fa-play"></i> Play Now
        </button>
        <button id="artist-play-next" style="display:flex; align-items:center; gap:6px; padding:8px 18px; background:var(--bg-panel); border:1px solid var(--border); border-radius:6px; color:var(--text-main); cursor:pointer; font-size: calc(14px + var(--font-offset)); font-weight:500; font-family:inherit;">
            <i class="fas fa-forward-step"></i> Play Next
        </button>
        <button id="artist-add-queue" style="display:flex; align-items:center; gap:6px; padding:8px 18px; background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; color:var(--text-main); cursor:pointer; font-size: calc(14px + var(--font-offset)); font-weight:500; font-family:inherit;">
            <i class="fas fa-list"></i> Add to Queue
        </button>
        <button id="artist-smart-dj" style="display:flex; align-items:center; gap:6px; padding:8px 18px; background:var(--text-main); border:1px solid var(--border); border-radius:6px; color:var(--bg-dark); cursor:pointer; font-size: calc(14px + var(--font-offset)); font-weight:500; font-family:inherit;">
            <i class="fas fa-wand-magic-sparkles"></i> Smart DJ
        </button>
    </div>

    <div style="margin-bottom:24px;">
        <h3 style="margin:0 0 12px; font-size: calc(16px + var(--font-offset)); font-weight:600; color:var(--text-main);">Top Songs</h3>
        <div id="artist-top-songs" class="artist-top-songs">Loading...</div>
    </div>

    <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px;">
        <h3 style="margin:0; font-size: calc(16px + var(--font-offset)); font-weight:600; color:var(--text-main);">Albums <span id="artist-album-count" style="font-weight:400; color:var(--text-muted); font-size: calc(14px + var(--font-offset));"></span></h3>
        ${VIEW_TOGGLE}
    </div>
    <div id="artist-album-grid" class="album-grid">Loading...</div>
`;

// ── Preload artist images at startup ──
export function preloadArtistImages(): Promise<void> {
    return new Promise(async (resolve) => {
        try {
            if (_allArtists.length === 0) {
                const raw = bridge.getArtists();
                const json = (raw && typeof raw.then === 'function') ? await raw : raw;
                _allArtists = JSON.parse(json || '[]');
            }
            const artistsWithImages = _allArtists.filter((a: any) => a.image_path);
            if (artistsWithImages.length === 0) { resolve(); return; }

            let loaded = 0;
            const total = artistsWithImages.length;
            const onDone = () => {
                if (++loaded >= total) resolve();
            };

            for (const a of artistsWithImages) {
                const src = (a.image_path as string).startsWith('/')
                    ? '/local' + a.image_path
                    : '/local/' + a.image_path;
                const img = new Image();
                img.onload = onDone;
                img.onerror = onDone;
                img.src = src;
            }
        } catch (_) { resolve(); }
    });
}

