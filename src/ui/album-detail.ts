// Shared album detail view - used by both the Artists page and the
// Albums page. Renders the full album banner (cover, artist name,
// year/genre info), a track list, and action buttons (Play Now /
// Add to Queue / Edit Metadata). The caller provides a back-button
// callback and a per-song row builder so each page controls its own
// navigation and song-level interactions (context menu, double-click,
// etc.).

import * as bridge from '../../bridge.js';
import { showPlaylistSpinner } from '../../src/player/controls/library-mini.ts';
import {
    playNow,
    playNext,
    addToQueueAction,
    startSmartDjAction,
    mkQueueItem,
} from '../../src/player/queue-actions.ts';
import { escHtml, formatDuration, localUrl, localUrlVersioned } from './shared.js';
import { showContextMenu } from './context-menu.js';
import { sendToBurnQueue } from './burn-queue.ts';

// ── Template ──

export const ALBUM_DETAIL_TEMPLATE = `
    <button id="album-back" style="background:none; border:none; color:var(--accent); cursor:pointer; font-size: calc(15px + var(--font-offset)); padding:0; margin-bottom:16px; align-self:flex-start; display:flex; align-items:center; gap:4px; text-shadow: var(--text-shadow);">
        <i class="fas fa-chevron-left"></i> <span id="album-back-name"></span>
    </button>

    <div id="album-banner" style="position:relative; display:flex; gap:24px; align-items:center; border-radius:12px; padding:24px; overflow:hidden; background:var(--bg-panel); margin-bottom:24px;">
        <button id="album-edit-btn" style="position:absolute; top:16px; right:16px; z-index:2; width:32px; height:32px; border-radius:6px; background:rgba(0,0,0,0.5); border:1px solid rgba(255,255,255,0.2); color:rgba(255,255,255,0.8); cursor:pointer; font-size: calc(14px + var(--font-offset)); display:flex; align-items:center; justify-content:center; backdrop-filter:blur(4px);"><i class="fas fa-pen"></i></button>
        <div id="album-banner-bg" style="display:none; position:absolute; inset:0; background-size:cover; background-position:center; filter:blur(40px); transform:scale(1.15); opacity:0.35; pointer-events:none;"></div>
        <div id="album-banner-cover" style="position:relative; z-index:1; width:160px; height:160px; border-radius:8px; overflow:hidden; flex-shrink:0; background:var(--bg-dark); display:flex; align-items:center; justify-content:center; box-shadow:0 4px 20px rgba(0,0,0,0.4);">
            <i class="album-icon"></i>
        </div>
        <div style="position:relative; z-index:1; display:flex; flex-direction:column; gap:8px;">
            <div style="font-size: calc(22px + var(--font-offset)); font-weight:600; color:var(--text-main); text-shadow:var(--text-shadow);"><span id="album-album-name"></span></div>
            <div style="font-size: calc(16px + var(--font-offset)); color:var(--accent); text-shadow:var(--text-shadow);"><span id="album-artist-name"></span></div>
            <div id="album-banner-info" style="font-size: calc(14px + var(--font-offset)); color:var(--text-muted); text-shadow:var(--text-shadow);"></div>
            <div id="album-genres" style="display:flex; gap:6px; margin-top:6px; flex-wrap:wrap;"></div>
        </div>
    </div>

    <div style="display:flex; gap:8px; margin-bottom:20px;">
        <button id="album-play-now" style="display:flex; align-items:center; gap:6px; padding:8px 18px; background:var(--accent); border:0; border-radius:6px; color:var(--text-main); cursor:pointer; font-size: calc(14px + var(--font-offset)); font-weight:500; font-family:inherit;">
            <i class="fas fa-play"></i> Play Now
        </button>
        <button id="album-play-next" style="display:flex; align-items:center; gap:6px; padding:8px 18px; background:var(--bg-panel); border:1px solid var(--border); border-radius:6px; color:var(--text-main); cursor:pointer; font-size: calc(14px + var(--font-offset)); font-weight:500; font-family:inherit;">
            <i class="fas fa-forward-step"></i> Play Next
        </button>
        <button id="album-add-queue" style="display:flex; align-items:center; gap:6px; padding:8px 18px; background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; color:var(--text-main); cursor:pointer; font-size: calc(14px + var(--font-offset)); font-weight:500; font-family:inherit;">
            <i class="fas fa-list"></i> Add to Queue
        </button>
        <button id="album-smart-dj" style="display:flex; align-items:center; gap:6px; padding:8px 18px; background:var(--text-main); border:1px solid var(--border); border-radius:6px; color:var(--bg-dark); cursor:pointer; font-size: calc(14px + var(--font-offset)); font-weight:500; font-family:inherit;">
            <i class="fas fa-wand-magic-sparkles"></i> Smart DJ
        </button>
    </div>

    <h3 style="margin:0 0 12px; font-size: calc(16px + var(--font-offset)); font-weight:600; color:var(--text-main);">Tracks</h3>
    <div id="album-song-list" class="artist-top-songs">Loading...</div>
`;

// ── Helpers ──
// mkQueueItem is imported from queue-actions.ts

export interface SongRowCallbacks {
    onClick: (song: any) => void;
    onDblClick?: (song: any) => void;
    onContextMenu?: (song: any, x: number, y: number) => void;
    multiContextItems?: (songs: any[]) => any[];
}

// ── Selection state (per-view, cleared on navigation) ──
const _selectedSongs = new Set<number>();
let _lastClickedSongId: number | null = null;
let _currentAlbumSongs: any[] = [];

export function clearSelection(): void {
    _selectedSongs.clear();
    _lastClickedSongId = null;
    _currentAlbumSongs = [];
    document.querySelectorAll('.artist-song-row.selected').forEach(el => el.classList.remove('selected'));
}

export function getSelectedSongs(): number[] {
    return Array.from(_selectedSongs);
}

export function setCurrentAlbumSongs(songs: any[]): void {
    _currentAlbumSongs = songs;
}

function _toggleSelection(songId: number, multi: boolean, range: boolean, allSongIds: number[]) {
    if (!multi && !range) {
        _selectedSongs.clear();
        _selectedSongs.add(songId);
    } else if (multi) {
        if (_selectedSongs.has(songId)) _selectedSongs.delete(songId);
        else _selectedSongs.add(songId);
    } else if (range && _lastClickedSongId !== null) {
        const startIdx = allSongIds.indexOf(_lastClickedSongId);
        const endIdx = allSongIds.indexOf(songId);
        if (startIdx >= 0 && endIdx >= 0) {
            const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
            for (let i = lo; i <= hi; i++) _selectedSongs.add(allSongIds[i]);
        }
    }
    _lastClickedSongId = songId;
}

function _updateRowSelection(row: HTMLElement, songId: number) {
    if (_selectedSongs.has(songId)) row.classList.add('selected');
    else row.classList.remove('selected');
}

// ── Multi-song context menu ──

export function buildMultiSongContextMenu(songs: any[], clearFn: () => void, extraItems: any[] = []): any[] {
    const items: any[] = [
        { label: `Play Now (${songs.length})`, icon: 'fas fa-play', action: () => {
            playNow(songs);
        }},
        { label: `Play Next (${songs.length})`, icon: 'fas fa-forward-step', action: () => {
            playNext(songs);
        }},
        { label: `Add to Queue (${songs.length})`, icon: 'fas fa-list', action: () => {
            addToQueueAction(songs);
        }},
        { label: `Send to Burn Queue (${songs.length})`, icon: 'cd-icon', action: () => {
            sendToBurnQueue({ kind: 'songs', songs });
        }},
        { separator: true },
        { label: 'Start Smart DJ', icon: 'fas fa-wand-magic-sparkles', action: () => {
            startSmartDjAction(songs, 'clicked');
        }},
    ];
    if (extraItems.length) {
        items.push({ separator: true });
        items.push(...extraItems);
    }
    items.push({ separator: true });
    items.push({ label: 'Deselect All', icon: 'fas fa-xmark', action: () => { clearFn(); } });
    return items;
}

// ── Song Row Builder ──

export function buildSongRow(song: any, num: number, cb: SongRowCallbacks, allSongIds: number[]): HTMLElement {
    const coverSrc = song.cover_art_path && song.cover_art_path !== 'not-found'
        ? localUrlVersioned(song.cover_art_path, song.cover_art_version)
        : '';
    const dur = formatDuration(song.duration_ms || 0);
    const plays = song.play_count || 0;

    const row = document.createElement('div');
    row.className = 'artist-song-row';
    row.innerHTML = `
        <span class="artist-song-num">${num}</span>
        <div class="artist-song-cover" style="position:relative; width:32px; height:32px; border-radius:3px; overflow:hidden; flex-shrink:0; background:var(--bg-panel); display:flex; align-items:center; justify-content:center;">
            ${coverSrc ? `<img src="${coverSrc}" style="width:100%; height:100%; object-fit:cover;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><i class="album-icon" style="display:none; color:var(--text-muted);"></i>` : '<i class="album-icon" style="color:var(--text-muted);"></i>'}
            <div class="play-overlay"><i class="fas fa-play" style="margin-left:2px;"></i></div>
        </div>
        <span class="artist-song-title" title="${escHtml(song.title || 'Untitled')}">${escHtml(song.title || 'Untitled')}</span>
        <span class="artist-song-album">${(song.genre || '').split(',').filter((g: string) => g.trim()).map((g: string) => `<span class="track-link" onclick="event.stopPropagation(); navigateToTracks('${escHtml(g.trim())}')">${escHtml(g.trim())}</span>`).join(', ')}</span>
        <span class="artist-song-dur">${dur}</span>
        <span class="artist-song-plays">${plays} play${plays !== 1 ? 's' : ''}</span>
    `;

    if (cb.onDblClick) row.addEventListener('dblclick', () => cb.onDblClick!(song));
    // Play button overlay
    row.querySelector('.play-overlay')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const playFn = cb.onDblClick || cb.onClick;
        if (playFn) playFn(song);
    });
    row.addEventListener('click', (e) => {
        if (_dragged) { _dragged = false; return; }
        const multi = e.ctrlKey || e.metaKey;
        const range = e.shiftKey;
        _toggleSelection(song.id || 0, multi, range, allSongIds);
        // Update visual state for all rows
        const songList = row.parentElement;
        if (songList) {
            songList.querySelectorAll('.artist-song-row').forEach((r, i) => {
                _updateRowSelection(r as HTMLElement, allSongIds[i]);
            });
        }
        if (!multi && !range) cb.onClick(song);
    });
    if (cb.onContextMenu) {
        row.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            // If multiple songs are selected and right-clicked song is selected, show multi-menu
            if (_selectedSongs.size > 1 && _selectedSongs.has(song.id || 0)) {
                const selectedSongs = _currentAlbumSongs.filter(s => _selectedSongs.has(s.id || 0));
                showContextMenu(buildMultiSongContextMenu(selectedSongs, clearSelection, cb.multiContextItems ? cb.multiContextItems(selectedSongs) : []), e.clientX, e.clientY);
            } else {
                cb.onContextMenu!(song, e.clientX, e.clientY);
            }
        });
    }

    let _dragged = false;
    row.draggable = true;
    row.addEventListener('dragstart', (e) => {
        _dragged = true;
        e.dataTransfer!.effectAllowed = 'copy';
        // If dragging a selected song, drag all selected
        if (_selectedSongs.has(song.id || 0) && _selectedSongs.size > 1) {
            const selectedData = Array.from(_selectedSongs).map(id => {
                const s = _currentAlbumSongs.find(a => a.id === id);
                return s ? { id: s.id, file_path: s.file_path, title: s.title || '', artist: s.artist || '', album: s.album || '', cover_art_path: s.cover_art_path || '', duration_ms: s.duration_ms || 0, rating: s.rating ?? 0 } : null;
            }).filter(Boolean);
            const json = JSON.stringify({ songs: selectedData });
            e.dataTransfer!.setData('application/aria-song', json);
            e.dataTransfer!.setData('text/plain', json);
            (window as any).__lastDragData = json;
        } else {
            const json = JSON.stringify({ id: song.id || 0, file_path: song.file_path, title: song.title || '', artist: song.artist || '', album: song.album || '', cover_art_path: song.cover_art_path || '' });
            e.dataTransfer!.setData('application/aria-song', json);
            e.dataTransfer!.setData('text/plain', json);
            (window as any).__lastDragData = json;
        }
    });
    row.addEventListener('dragend', () => { _dragged = false; });

    return row;
}

export function buildContextMenuItems(song: any): any[] {
    return [
        { label: 'Play Now', icon: 'fas fa-play', action: () => {
            playNow([song]);
        }},
        { label: 'Play Next', icon: 'fas fa-forward-step', action: () => {
            playNext([song]);
        }},
        { label: 'Add to Queue', icon: 'fas fa-list', action: () => {
            addToQueueAction([song]);
        }},
        { label: 'Add to Playlist…', icon: 'fas fa-list-ul', action: () => {
            import('./playlists-ui.ts').then(m => m.openAddToPlaylistModal(song));
        }},
        { separator: true },
        { label: 'Start Smart DJ', icon: 'fas fa-wand-magic-sparkles', action: () => {
            startSmartDjAction([song], 'clicked');
        }},
        { label: song.exclude_from_smart_dj ? 'Include in Smart DJ' : 'Exclude from Smart DJ', icon: 'fas fa-wand-magic-sparkles', action: () => {
            const newVal = !song.exclude_from_smart_dj;
            bridge.setSongExcludeSmartDj(song.id, newVal);
            song.exclude_from_smart_dj = newVal ? 1 : 0;
        }},
        { separator: true },
        { label: 'Like', icon: 'fas fa-heart', action: () => {
            bridge.setSongRating(song.id, song.rating === 2 ? 0 : 2);
        }},
        { label: 'Dislike', icon: 'fas fa-heart-crack', action: () => {
            bridge.setSongRating(song.id, song.rating === 1 ? 0 : 1);
        }},
        { separator: true },
        { label: 'Send to Burn Queue', icon: 'cd-icon', action: () => {
            sendToBurnQueue({ kind: 'songs', songs: [song] });
        }},
        { label: 'Edit Lyrics', icon: 'fas fa-microphone', action: () => {
            window.location.hash = '#/editor?song=' + song.id;
        }},
        { label: 'Edit Metadata', icon: 'fas fa-tags', action: () => {
            window.location.hash = '#/metadata?song=' + song.id;
        }},
        { separator: true },
        { label: 'Open File Location', icon: 'fas fa-folder-open', action: () => {
            if (song.file_path) bridge.revealInFileManager(song.file_path);
        }},
    ];
}

// ── Render ──

export interface AlbumDetailOptions {
    host: HTMLElement;
    currentArtist: string;
    currentAlbum: string;
    /** Called when the user clicks the back button. */
    onBack: () => void;
    /** Callbacks for per-page song interaction. */
    songRowCallbacks: SongRowCallbacks;
}

export async function renderAlbumDetail(opts: AlbumDetailOptions): Promise<void> {
    const { host, currentArtist, currentAlbum, onBack, songRowCallbacks } = opts;

    host.innerHTML = ALBUM_DETAIL_TEMPLATE;

    const albumNameEl = host.querySelector('#album-album-name');
    const artistNameEl = host.querySelector('#album-artist-name');
    const backNameEl = host.querySelector('#album-back-name');
    if (albumNameEl) albumNameEl.textContent = currentAlbum;
    if (artistNameEl) artistNameEl.textContent = currentArtist;
    if (backNameEl) backNameEl.textContent = currentArtist;

    const bg = host.querySelector('#album-banner-bg') as HTMLElement;
    const cover = host.querySelector('#album-banner-cover') as HTMLElement;
    const info = host.querySelector('#album-banner-info');
    const songList = host.querySelector('#album-song-list');

    let albumSongs: any[] = [];
    let coverPath = '';
    let coverVersion = '';

    try {
        const raw = bridge.getSongsByAlbum(currentAlbum);
        const json = (raw && typeof raw.then === 'function') ? await raw : raw;
        albumSongs = JSON.parse(json || '[]');
    } catch (_) {}

    if (albumSongs.length > 0) {
        const firstWithCover = albumSongs.find((s: any) => s.cover_art_path && s.cover_art_path !== 'not-found');
        coverPath = firstWithCover ? firstWithCover.cover_art_path : '';
        coverVersion = firstWithCover ? firstWithCover.cover_art_version : '';

        const totalDur = albumSongs.reduce((sum: number, s: any) => sum + (s.duration_ms || 0), 0);
        const year = albumSongs.find((s: any) => s.year)?.year || '';
        const genres = [...new Set(albumSongs.flatMap((s: any) => (s.genre || '').split(',').map((g: string) => g.trim()).filter(Boolean)))] as string[];

        if (info) {
            const parts: string[] = [];
            if (year) parts.push(String(year));
            parts.push(`${albumSongs.length} songs`);
            parts.push(formatDuration(totalDur));
            info.textContent = parts.join(' · ');
        }

        // Render genre pills in their own row below the info
        const genresEl = host.querySelector('#album-genres');
        if (genresEl && genres.length) {
            genresEl.innerHTML = genres.map(g =>
                `<span style="display:inline-block; padding:3px 10px; border-radius:12px; font-size:calc(12px + var(--font-offset)); color:rgba(255,255,255,0.9); background:rgba(255,255,255,0.15); cursor:pointer; border:1px solid rgba(255,255,255,0.2); text-shadow:var(--text-shadow);" class="genre-link" onclick="event.stopPropagation(); navigateToTracks('${escHtml(g)}')">${escHtml(g)}</span>`
            ).join('');
        }

        if (coverPath) {
            const src = localUrlVersioned(coverPath, coverVersion);
            if (bg) { bg.style.backgroundImage = `url("${src}")`; bg.style.display = ''; }
            if (cover) {
                cover.innerHTML = `<img src="${src}" style="width:100%; height:100%; object-fit:cover;">`;
            }
        }
    }

    // Clear previous selection
    clearSelection();
    _currentAlbumSongs = albumSongs;

    if (songList) {
        if (albumSongs.length === 0) {
            songList.innerHTML = '<div style="padding:20px; color:var(--text-muted);">No songs found</div>';
        } else {
            songList.innerHTML = '';
            const songIds = albumSongs.map((s: any) => s.id || 0);
            albumSongs.forEach((song: any, i: number) => {
                songList.appendChild(buildSongRow(song, i + 1, songRowCallbacks, songIds));
            });
        }
    }

    // ── Back button ──
    const backBtn = host.querySelector('#album-back');
    if (backBtn) {
        backBtn.addEventListener('click', () => onBack());
    }

    // ── Action buttons ──
    const playNowBtn = host.querySelector('#album-play-now');
    if (playNowBtn && albumSongs.length > 0) {
        playNowBtn.addEventListener('click', async () => {
            showPlaylistSpinner();
            await new Promise(r => setTimeout(r, 0));
            playNow(albumSongs);
        });
    }

    const addQueueBtn = host.querySelector('#album-add-queue');
    if (addQueueBtn && albumSongs.length > 0) {
        addQueueBtn.addEventListener('click', async () => {
            showPlaylistSpinner();
            await new Promise(r => setTimeout(r, 0));
            addToQueueAction(albumSongs);
        });
    }

    const playNextBtn = host.querySelector('#album-play-next');
    if (playNextBtn && albumSongs.length > 0) {
        playNextBtn.addEventListener('click', async () => {
            showPlaylistSpinner();
            await new Promise(r => setTimeout(r, 0));
            playNext(albumSongs);
        });
    }

    const smartDjBtn = host.querySelector('#album-smart-dj');
    if (smartDjBtn && albumSongs.length > 0) {
        smartDjBtn.addEventListener('click', async () => {
            showPlaylistSpinner();
            await new Promise(r => setTimeout(r, 0));
            startSmartDjAction(albumSongs, 'album-random');
        });
    }

    const editBtn = host.querySelector('#album-edit-btn');
    if (editBtn && albumSongs.length > 0) {
        const firstSongId = albumSongs[0].id || 0;
        editBtn.title = 'Edit Album Metadata';
        editBtn.addEventListener('click', () => {
            const encArtist = encodeURIComponent(currentArtist);
            const encAlbum = encodeURIComponent(currentAlbum);
            window.location.hash = `#/metadata?album=${encAlbum}&artist=${encArtist}&song=${firstSongId}`;
        });
    }
}
