// ── Playlists UI ──
// Main page: a grid of playlist cards (color/cover, name, song count).
// Detail view: an album-like banner + reorderable track list.
// Drag-to-reorder works on both the cards and the detail track list.

import * as bridge from '../../bridge.js';
import { escHtml, formatDuration, localUrl, localUrlVersioned } from './shared.js';
import { showContextMenu } from './context-menu.js';
import { openPlaylistColorModal, randomPlaylistColor } from './playlist-color.ts';
import { playNow, playNext, addToQueueAction } from '../../src/player/queue-actions.ts';
import {
    buildSongRow,
    buildContextMenuItems,
    clearSelection,
    setCurrentAlbumSongs,
    type SongRowCallbacks,
} from './album-detail.ts';

let _playlists: any[] = [];
let _currentPlaylistId: number | null = null;
let _subView: 'grid' | 'detail' = 'grid';
let _detailSongs: any[] = [];

function showToast(msg: string): void {
    const el = document.createElement('div');
    el.textContent = msg;
    el.className = 'aria-toast';
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2500);
}

function parseJson(raw: any, fallback: any): any {
    if (raw && typeof raw.then === 'function') return fallback;
    try { return JSON.parse(raw || '[]'); } catch (_) { return fallback; }
}

async function resolveJson(raw: any, fallback: any): Promise<any> {
    if (raw && typeof raw.then === 'function') {
        try { return JSON.parse(await raw); } catch (_) { return fallback; }
    }
    return parseJson(raw, fallback);
}

function ensureDragIndicator(): HTMLElement {
    let ind = document.getElementById('drag-indicator') as HTMLElement | null;
    if (!ind) {
        ind = document.createElement('div');
        ind.id = 'drag-indicator';
        ind.style.cssText = 'height:2px; background:var(--accent); border-radius:1px; pointer-events:none; display:none; flex-shrink:0; margin:0 0;';
        document.body.appendChild(ind);
    }
    return ind;
}

// ── Mount ──

export function mountPlaylists(): void {
    const section = document.getElementById('section-playlists');
    if (!section) return;
    const start = () => {
        if (_subView === 'detail' && _currentPlaylistId != null) {
            renderDetail(_currentPlaylistId);
        } else {
            _subView = 'grid';
            renderGrid(section);
        }
    };
    if (bridge.isReady()) start();
    else document.addEventListener('bridge-ready', start, { once: true });
    document.addEventListener('library-songs-changed', () => {
        if (_subView === 'grid') renderGrid(section);
        else if (_subView === 'detail' && _currentPlaylistId != null) renderDetail(_currentPlaylistId);
    });
    document.addEventListener('playlists-changed', () => {
        if (_subView === 'grid') renderGrid(section);
    });
}

export function resetPlaylistsToGrid(): void {
    if (_subView === 'grid') return;
    _subView = 'grid';
    _currentPlaylistId = null;
    const section = document.getElementById('section-playlists');
    if (section) renderGrid(section);
}

// ── Grid (main page) ──

async function renderGrid(section: HTMLElement): Promise<void> {
    if (!bridge.isReady()) return;
    _subView = 'grid';
    _currentPlaylistId = null;
    clearSelection();
    _playlists = await resolveJson(bridge.getPlaylists(), []);

    section.innerHTML = `
        <div style="padding:24px 0;">
            <div class="page-header-rule">
                <h3 style="margin:0 0 8px; font-size:calc(18px + var(--font-offset)); font-weight:600; color:var(--text-main);">
                    Playlists
                </h3>
                <div style="font-size:calc(13px + var(--font-offset)); color:var(--text-muted);">
                    Right-click any track and choose "Add to Playlist…". Right-click a playlist to rename or delete. Drag to reorder.
                </div>
            </div>
            <div id="playlist-grid" style="display:grid; grid-template-columns:repeat(auto-fill, minmax(160px, 1fr)); gap:16px;"></div>
        </div>
    `;

    const grid = document.getElementById('playlist-grid') as HTMLElement;
    const newCard = document.createElement('div');
    newCard.id = 'playlist-new-card';
    newCard.style.cssText = 'border:1px dashed var(--border); border-radius:10px; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:8px; padding:20px; cursor:pointer; min-height:180px; color:var(--text-muted); background:var(--bg-panel);';
    newCard.innerHTML = '<i class="fas fa-plus" style="font-size:calc(24px + var(--font-offset)); color:var(--accent);"></i><span style="font-size:calc(13px + var(--font-offset));">New Playlist</span>';
    newCard.addEventListener('click', () => beginCreatePlaylist(grid, newCard));
    grid.appendChild(newCard);

    _playlists.forEach((p: any) => grid.appendChild(buildPlaylistCard(p)));
    bindCardDnD(grid);
}

function buildPlaylistCard(p: any): HTMLElement {
    const card = document.createElement('div');
    card.className = 'playlist-card';
    card.dataset.playlistId = String(p.id);
    card.draggable = true;
    card.style.cssText = 'border-radius:10px; overflow:hidden; background:var(--bg-panel); border:1px solid var(--border); cursor:pointer;';

    const hasCover = p.cover_art_path && p.cover_art_path !== 'not-found';
    const coverStyle = p.color ? `background:${p.color};` : 'background:var(--bg-dark);';
    const coverImg = hasCover ? `<img src="${localUrlVersioned(p.cover_art_path, p.cover_art_version)}" loading="lazy" decoding="async" style="width:100%; height:100%; object-fit:cover; position:absolute; inset:0;" onerror="this.remove();">` : '';

    card.innerHTML = `
        <div class="playlist-cover" style="position:relative; aspect-ratio:1; ${coverStyle} display:flex; align-items:center; justify-content:center;">
            ${coverImg}
            <i class="fas fa-list" style="font-size:calc(32px + var(--font-offset)); color:rgba(255,255,255,0.35);"></i>
        </div>
        <div style="padding:10px 12px;">
            <div class="playlist-card-name" style="font-size:calc(14px + var(--font-offset)); font-weight:600; color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(p.name)}</div>
            <div class="playlist-card-count" style="font-size:calc(12px + var(--font-offset)); color:var(--text-muted);">${p.song_count || 0} song${(p.song_count || 0) === 1 ? '' : 's'}</div>
        </div>
    `;

    card.addEventListener('click', () => renderDetail(p.id));

    card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showContextMenu([
            { label: 'Play', icon: 'fas fa-play', action: () => { playPlaylist(p.id); } },
            { separator: true },
            { label: 'Rename', icon: 'fas fa-pen', action: () => beginRenameCard(card, p.id) },
            { label: 'Change Color', icon: 'fas fa-palette', action: () => openPlaylistColorModal(p.id, p.color || '') },
            { label: 'Delete', icon: 'fas fa-trash', action: () => confirmDeleteCard(card, p.id) },
        ], e.clientX, e.clientY);
    });

    return card;
}

async function playPlaylist(id: number): Promise<void> {
    const songs = await resolveJson(bridge.getPlaylistSongs(id), []);
    if (!songs.length) { showToast('This playlist is empty'); return; }
    playNow(songs);
}

function beginCreatePlaylist(grid: HTMLElement, newCard: HTMLElement): void {
    newCard.style.cssText = 'border:1px solid var(--border); border-radius:10px; padding:20px; background:var(--bg-panel); min-height:180px; display:flex; flex-direction:column; align-items:center; justify-content:center;';
    newCard.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.style.cssText = 'width:100%; display:flex; flex-direction:column; gap:8px;';
    const input = document.createElement('input');
    input.placeholder = 'Playlist name...';
    input.style.cssText = 'width:100%; background:var(--bg-dark); color:var(--text-main); border:1px solid var(--accent); border-radius:6px; padding:10px; font-size:calc(13px + var(--font-offset)); outline:none; box-sizing:border-box;';
    const btn = document.createElement('button');
    btn.className = 'btn btn-primary';
    btn.textContent = 'Create';
    wrap.appendChild(input);
    wrap.appendChild(btn);
    newCard.appendChild(wrap);
    input.focus();
    const doCreate = async () => {
        const name = input.value.trim();
        if (!name) return;
        try { await bridge.createPlaylist(name, randomPlaylistColor()); } catch (_) {}
        document.dispatchEvent(new Event('playlists-changed'));
    };
    btn.addEventListener('click', doCreate);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doCreate(); });
}

function beginRenameCard(card: HTMLElement, id: number): void {
    const nameEl = card.querySelector('.playlist-card-name') as HTMLElement;
    if (!nameEl) return;
    const input = document.createElement('input');
    input.value = nameEl.textContent || '';
    input.style.cssText = 'width:100%; background:var(--bg-dark); color:var(--text-main); border:1px solid var(--accent); border-radius:4px; padding:4px 6px; font-size:calc(14px + var(--font-offset)); font-weight:600; outline:none; box-sizing:border-box;';
    const done = () => {
        const name = input.value.trim();
        if (name) bridge.renamePlaylist(id, name);
        document.dispatchEvent(new Event('playlists-changed'));
    };
    input.addEventListener('blur', done);
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') input.blur();
        if (e.key === 'Escape') { input.value = nameEl.textContent || ''; input.blur(); }
    });
    nameEl.replaceWith(input);
    input.focus();
}

function confirmDeleteCard(card: HTMLElement, id: number): void {
    const nameEl = card.querySelector('.playlist-card-name') as HTMLElement;
    if (!nameEl) return;
    nameEl.innerHTML = '<span style="color:var(--warning);">Delete this playlist?</span>';
    const countEl = card.querySelector('.playlist-card-count') as HTMLElement;
    if (countEl) countEl.style.display = 'none';
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex; gap:6px; margin-top:6px;';
    const yes = document.createElement('button');
    yes.textContent = 'Yes';
    yes.style.cssText = 'flex:1; background:var(--accent); color:var(--text-main); border:0; border-radius:4px; padding:4px 8px; cursor:pointer; font-size:calc(12px + var(--font-offset));';
    const no = document.createElement('button');
    no.textContent = 'Cancel';
    no.style.cssText = 'flex:1; background:var(--bg-dark); color:var(--text-main); border:1px solid var(--border); border-radius:4px; padding:4px 8px; cursor:pointer; font-size:calc(12px + var(--font-offset));';
    yes.addEventListener('click', () => {
        bridge.deletePlaylist(id);
        document.dispatchEvent(new Event('playlists-changed'));
    });
    no.addEventListener('click', () => document.dispatchEvent(new Event('playlists-changed')));
    actions.appendChild(yes);
    actions.appendChild(no);
    nameEl.after(actions);
}

function bindCardDnD(grid: HTMLElement): void {
    if ((grid as any)._dndBound) return;
    (grid as any)._dndBound = true;
    const ind = ensureDragIndicator();

    grid.addEventListener('dragstart', (e) => {
        const card = (e.target as HTMLElement).closest('.playlist-card') as HTMLElement | null;
        if (!card) return;
        e.dataTransfer!.effectAllowed = 'move';
        e.dataTransfer!.setData('text/plain', card.dataset.playlistId || '');
        (window as any)._playlistDragId = card.dataset.playlistId;
        card.style.opacity = '0.4';
    });
    grid.addEventListener('dragend', (e) => {
        const card = (e.target as HTMLElement).closest('.playlist-card') as HTMLElement | null;
        if (card) card.style.opacity = '';
        (window as any)._playlistDragId = null;
    });
    grid.addEventListener('dragenter', (e) => e.preventDefault());
    grid.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (!(window as any)._playlistDragId) return;
        e.dataTransfer!.dropEffect = 'move';
        const cards = Array.from(grid.querySelectorAll('.playlist-card')) as HTMLElement[];
        let best: HTMLElement | null = null;
        let bestDist = Infinity;
        for (const c of cards) {
            const r = c.getBoundingClientRect();
            const mid = r.top + r.height / 2;
            const d = Math.abs(e.clientY - mid);
            if (d < bestDist) { bestDist = d; best = c; }
        }
        if (best) {
            const r = best.getBoundingClientRect();
            const mid = r.top + r.height / 2;
            if (e.clientY < mid) grid.insertBefore(ind, best);
            else grid.insertBefore(ind, best.nextSibling);
            ind.style.display = '';
        }
    });
    grid.addEventListener('drop', (e) => {
        e.preventDefault();
        const srcId = (window as any)._playlistDragId;
        (window as any)._playlistDragId = null;
        ind.style.display = 'none';
        if (!srcId) return;
        const src = grid.querySelector('.playlist-card[data-playlist-id="' + srcId + '"]') as HTMLElement | null;
        if (!src) return;
        const ref = ind.nextSibling;
        grid.insertBefore(src, ref);
        const ids = Array.from(grid.querySelectorAll('.playlist-card')).map((c) => parseInt((c as HTMLElement).dataset.playlistId || '', 10));
        bridge.reorderPlaylists(ids);
    });
    grid.addEventListener('dragleave', (e) => {
        if (!grid.contains(e.relatedTarget as Node)) ind.style.display = 'none';
    });
}

// ── Detail ──

async function renderDetail(id: number): Promise<void> {
    if (!bridge.isReady()) return;
    _subView = 'detail';
    _currentPlaylistId = id;
    clearSelection();

    _playlists = await resolveJson(bridge.getPlaylists(), []);
    const pl = _playlists.find((p: any) => p.id === id) || null;
    if (!pl) { showToast('Playlist not found'); resetPlaylistsToGrid(); return; }

    _detailSongs = await resolveJson(bridge.getPlaylistSongs(id), []);
    setCurrentAlbumSongs(_detailSongs);

    const section = document.getElementById('section-playlists')!;
    section.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.style.cssText = 'padding:24px 0;';
    wrap.innerHTML = `
        <button id="pl-back" style="background:none; border:none; color:var(--accent); cursor:pointer; font-size: calc(15px + var(--font-offset)); padding:0; margin-bottom:16px; align-self:flex-start; display:flex; align-items:center; gap:4px;">
            <i class="fas fa-chevron-left"></i> <span>Playlists</span>
        </button>
        <div id="pl-banner" style="position:relative; display:flex; gap:24px; align-items:center; border-radius:12px; padding:24px; overflow:hidden; background:var(--bg-panel); margin-bottom:24px;">
            <button id="pl-edit-btn" style="position:absolute; top:16px; right:16px; z-index:2; width:32px; height:32px; border-radius:6px; background:rgba(0,0,0,0.5); border:1px solid rgba(255,255,255,0.2); color:rgba(255,255,255,0.8); cursor:pointer; font-size: calc(14px + var(--font-offset)); display:flex; align-items:center; justify-content:center; backdrop-filter:blur(4px);"><i class="fas fa-pen"></i></button>
            <div id="pl-banner-bg" style="display:none; position:absolute; inset:0; background-size:cover; background-position:center; filter:blur(40px); transform:scale(1.15); opacity:0.35; pointer-events:none;"></div>
            <div id="pl-cover" style="position:relative; z-index:1; width:160px; height:160px; border-radius:8px; overflow:hidden; flex-shrink:0; display:flex; align-items:center; justify-content:center; box-shadow:0 4px 20px rgba(0,0,0,0.4);"></div>
            <div style="position:relative; z-index:1; display:flex; flex-direction:column; gap:8px; min-width:0;">
                <div id="pl-name" style="font-size: calc(22px + var(--font-offset)); font-weight:600; color:var(--text-main);"></div>
                <div id="pl-info" style="font-size: calc(14px + var(--font-offset)); color:var(--text-muted);"></div>
            </div>
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:20px;">
            <button id="pl-play" class="btn btn-primary" style="display:flex; align-items:center; gap:6px;"><i class="fas fa-play"></i> Play</button>
            <button id="pl-play-next" class="btn" style="display:flex; align-items:center; gap:6px;"><i class="fas fa-forward-step"></i> Play Next</button>
            <button id="pl-add-queue" class="btn" style="display:flex; align-items:center; gap:6px;"><i class="fas fa-list"></i> Add to Queue</button>
        </div>
        <h3 style="margin:0 0 12px; font-size: calc(16px + var(--font-offset)); font-weight:600; color:var(--text-main);">Tracks</h3>
        <div id="pl-song-list" class="artist-top-songs">Loading...</div>
    `;
    section.appendChild(wrap);

    document.getElementById('pl-back')!.addEventListener('click', resetPlaylistsToGrid);

    // Cover / banner
    const coverEl = document.getElementById('pl-cover') as HTMLElement;
    const bgEl = document.getElementById('pl-banner-bg') as HTMLElement;
    const hasCover = pl.cover_art_path && pl.cover_art_path !== 'not-found';
    if (hasCover) {
        const src = localUrlVersioned(pl.cover_art_path, pl.cover_art_version);
        bgEl.style.backgroundImage = `url("${src}")`;
        bgEl.style.display = '';
        coverEl.style.background = 'var(--bg-dark)';
        coverEl.innerHTML = `<img src="${src}" style="width:100%; height:100%; object-fit:cover;">`;
    } else {
        // Blurred color backdrop (same effect as the album banner)
        bgEl.style.background = pl.color || 'var(--bg-dark)';
        bgEl.style.backgroundImage = 'none';
        bgEl.style.display = '';
        coverEl.style.background = pl.color || 'var(--bg-dark)';
        coverEl.innerHTML = '<i class="fas fa-list" style="font-size:calc(48px + var(--font-offset)); color:rgba(255,255,255,0.35);"></i>';
    }

    const nameEl = document.getElementById('pl-name') as HTMLElement;
    nameEl.textContent = pl.name;

    const totalDur = _detailSongs.reduce((sum: number, s: any) => sum + (s.duration_ms || 0), 0);
    (document.getElementById('pl-info') as HTMLElement).textContent =
        `${_detailSongs.length} song${_detailSongs.length === 1 ? '' : 's'} · ${formatDuration(totalDur)}`;

    // Actions
    document.getElementById('pl-play')!.addEventListener('click', () => { if (_detailSongs.length) playNow(_detailSongs); });
    document.getElementById('pl-play-next')!.addEventListener('click', () => { if (_detailSongs.length) playNext(_detailSongs); });
    document.getElementById('pl-add-queue')!.addEventListener('click', () => { if (_detailSongs.length) addToQueueAction(_detailSongs); });
    const editBtn = document.getElementById('pl-edit-btn');
    if (editBtn) {
        editBtn.title = 'Edit Playlist';
        editBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openPlaylistEditModal(id);
        });
    }

    // Song list
    const list = document.getElementById('pl-song-list') as HTMLElement;
    if (!_detailSongs.length) {
        list.innerHTML = '<div style="padding:20px; color:var(--text-muted);">No songs yet. Right-click any track and choose "Add to Playlist…".</div>';
        return;
    }
    list.innerHTML = '';
    const songIds = _detailSongs.map((s: any) => s.id || 0);
    const callbacks: SongRowCallbacks = {
        onClick: () => {},
        onDblClick: (song) => { playNow([song]); },
        onContextMenu: (song, x, y) => {
            const items = buildContextMenuItems(song);
            items.push({ separator: true });
            items.push({
                label: 'Remove from this playlist', icon: 'fas fa-trash', action: () => {
                    bridge.removeSongFromPlaylist(id, song.id);
                    renderDetail(id);
                },
            });
            showContextMenu(items, x, y);
        },
        multiContextItems: (songs) => [
            {
                label: `Remove from Playlist (${songs.length})`, icon: 'fas fa-trash', action: () => {
                    songs.forEach((s: any) => bridge.removeSongFromPlaylist(id, s.id));
                    renderDetail(id);
                },
            },
        ],
    };
    _detailSongs.forEach((song: any, i: number) => {
        const row = buildSongRow(song, i + 1, callbacks, songIds);
        row.dataset.songId = String(song.id || 0);
        list.appendChild(row);
    });
    bindSongDnD(list);
}

function bindSongDnD(list: HTMLElement): void {
    if ((list as any)._dndBound) return;
    (list as any)._dndBound = true;
    const ind = ensureDragIndicator();

    list.addEventListener('dragstart', (e) => {
        const row = (e.target as HTMLElement).closest('.artist-song-row') as HTMLElement | null;
        if (!row) return;
        e.dataTransfer!.effectAllowed = 'move';
        (window as any)._playlistSongDragId = row.dataset.songId;
    });
    list.addEventListener('dragend', () => { (window as any)._playlistSongDragId = null; });
    list.addEventListener('dragenter', (e) => e.preventDefault());
    list.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (!(window as any)._playlistSongDragId) return;
        e.dataTransfer!.dropEffect = 'move';
        const rows = Array.from(list.querySelectorAll('.artist-song-row')) as HTMLElement[];
        let best: HTMLElement | null = null;
        let bestDist = Infinity;
        for (const r of rows) {
            const rect = r.getBoundingClientRect();
            const mid = rect.top + rect.height / 2;
            const d = Math.abs(e.clientY - mid);
            if (d < bestDist) { bestDist = d; best = r; }
        }
        if (best) {
            const rect = best.getBoundingClientRect();
            const mid = rect.top + rect.height / 2;
            if (e.clientY < mid) list.insertBefore(ind, best);
            else list.insertBefore(ind, best.nextSibling);
            ind.style.display = '';
        }
    });
    list.addEventListener('drop', (e) => {
        e.preventDefault();
        const srcId = (window as any)._playlistSongDragId;
        (window as any)._playlistSongDragId = null;
        ind.style.display = 'none';
        if (!srcId || _currentPlaylistId == null) return;
        const src = list.querySelector('.artist-song-row[data-song-id="' + srcId + '"]') as HTMLElement | null;
        if (!src) return;
        const ref = ind.nextSibling;
        list.insertBefore(src, ref);
        const order = Array.from(list.querySelectorAll('.artist-song-row')).map((r) => parseInt((r as HTMLElement).dataset.songId || '', 10));
        bridge.reorderPlaylist(_currentPlaylistId, order);
        const byId: any = {};
        _detailSongs.forEach((s: any) => { byId[s.id] = s; });
        _detailSongs = order.map((id) => byId[id]).filter(Boolean);
        setCurrentAlbumSongs(_detailSongs);
    });
    list.addEventListener('dragleave', (e) => {
        if (!list.contains(e.relatedTarget as Node)) ind.style.display = 'none';
    });
}

// ── Add to Playlist modal ──

export function openAddToPlaylistModal(song: any): void {
    const modal = document.getElementById('add-to-playlist-modal') as HTMLElement;
    if (!modal) return;
    const list = document.getElementById('atp-list') as HTMLElement;
    const input = document.getElementById('atp-new-name') as HTMLInputElement;
    const newBtn = document.getElementById('atp-new-btn') as HTMLElement;

    const close = () => { modal.style.display = 'none'; };

    list.innerHTML = '<div style="font-size:calc(13px + var(--font-offset)); color:var(--text-muted); padding:8px 0;">Loading...</div>';
    modal.style.display = 'flex';

    const doCreate = async () => {
        const name = input.value.trim();
        if (!name) return;
        let newId = 0;
        try { newId = await bridge.createPlaylist(name, randomPlaylistColor()); } catch (_) { newId = 0; }
        if (!newId) { showToast('Could not create playlist'); return; }
        let added = false;
        try {
            const r = bridge.addSongToPlaylist(newId, song.id);
            added = (r && typeof r.then === 'function') ? await r : !!r;
        } catch (_) {}
        close();
        document.dispatchEvent(new Event('playlists-changed'));
        showToast(added ? 'Added to ' + name : 'Already in playlist');
    };

    document.getElementById('atp-close')!.onclick = close;
    newBtn.onclick = doCreate;
    input.value = '';
    input.onkeydown = (e) => { if (e.key === 'Enter') doCreate(); };
    modal.onmousedown = (e) => { if (e.target === modal) close(); };
    input.focus();

    resolveJson(bridge.getPlaylists(), []).then((playlists: any[]) => {
        if (modal.style.display === 'none') return;
        list.innerHTML = '';
        if (!playlists.length) {
            list.innerHTML = '<div style="font-size:calc(13px + var(--font-offset)); color:var(--text-muted); padding:8px 0;">No playlists yet. Create one below.</div>';
            return;
        }
        playlists.forEach((p: any) => {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex; align-items:center; gap:10px; padding:8px 10px; border-radius:6px; cursor:pointer;';
            row.innerHTML = `<span style="width:14px; height:14px; border-radius:4px; flex-shrink:0; ${p.color ? 'background:' + p.color : 'background:var(--bg-dark)'}"></span><span style="flex:1; font-size:calc(14px + var(--font-offset)); color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(p.name)}</span><span style="font-size:calc(12px + var(--font-offset)); color:var(--text-muted);">${p.song_count || 0}</span>`;
            row.addEventListener('mouseenter', () => { row.style.background = 'var(--bg-dark)'; });
            row.addEventListener('mouseleave', () => { row.style.background = 'transparent'; });
            row.addEventListener('click', async () => {
                let added = false;
                try {
                    const r = bridge.addSongToPlaylist(p.id, song.id);
                    added = (r && typeof r.then === 'function') ? await r : !!r;
                } catch (_) {}
                close();
                document.dispatchEvent(new Event('playlists-changed'));
                showToast(added ? 'Added to ' + p.name : 'Already in playlist');
            });
            list.appendChild(row);
        });
    });
}

// ── Edit Playlist modal ──

async function applyPlaylistImage(playlistId: number, source: string): Promise<string> {
    try {
        const r: any = bridge.savePlaylistCover(playlistId, source);
        const path = r && typeof r.then === 'function' ? await r : r;
        return path || '';
    } catch (_) { return ''; }
}

function updatePlaylistEditPreview(imagePath: string, color: string): void {
    const img = document.getElementById('playlist-edit-img') as HTMLImageElement;
    const preview = document.getElementById('playlist-edit-preview') as HTMLElement;
    const placeholder = preview?.querySelector('.fa-list') as HTMLElement;
    if (!preview || !img) return;
    if (imagePath) {
        img.src = localUrl(imagePath);
        img.style.display = '';
        if (placeholder) placeholder.style.display = 'none';
    } else {
        img.style.display = 'none';
        if (placeholder) placeholder.style.display = '';
        preview.style.background = color || 'var(--bg-dark)';
    }
}

function wireCoverSearchForPlaylist(playlistId: number): void {
    const results = document.getElementById('cover-search-results');
    if (!results) return;
    results.querySelectorAll('.cover-search-item').forEach((item) => {
        delete (item as any)._artistWired;
        delete (item as any)._playlistWired;
    });
    results.querySelectorAll('.cover-search-item').forEach((item) => {
        const url = item.getAttribute('data-url');
        if (!url || (item as any)._playlistWired) return;
        (item as any)._playlistWired = true;
        item.addEventListener('click', async (e) => {
            e.stopPropagation();
            e.stopImmediatePropagation();
            const path = await applyPlaylistImage(playlistId, url);
            const modal = document.getElementById('cover-search-modal') as HTMLElement;
            if (modal) modal.style.display = 'none';
            if (path) {
                updatePlaylistEditPreview(path, '');
                renderDetail(playlistId);
            }
        });
    });
}

async function doPlaylistImageSearch(query: string, playlistId: number): Promise<void> {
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
                `<div class="cover-search-item" data-url="${r.url}"><img src="${r.thumbnail || r.url}" alt=""></div>`
            ).join('');
            setTimeout(() => wireCoverSearchForPlaylist(playlistId), 100);
        }
    } catch (_) {
        resultsGrid.innerHTML = '<div style="grid-column:1/-1; padding:20px; text-align:center; color:var(--text-muted);">Search failed</div>';
    }
}

// Make the shared cover-search-modal behave for playlists (idempotent; the
// artists module guards its handlers with the same flag).
(function wireCoverSearchShared() {
    const closeBtn = document.getElementById('cover-search-close');
    if (closeBtn) closeBtn.addEventListener('click', () => {
        const m = document.getElementById('cover-search-modal');
        if (m) m.style.display = 'none';
    });
    const modal = document.getElementById('cover-search-modal');
    if (modal) {
        modal.addEventListener('mousedown', function (e) {
            if (e.target === modal) (modal as HTMLElement).style.display = 'none';
        });
    }
    const btn = document.getElementById('cover-search-btn');
    if (btn) btn.addEventListener('click', () => {
        if (!(window as any)._playlistCoverSearchActive) return;
        const input = document.getElementById('cover-search-input') as HTMLInputElement;
        const q = input?.value?.trim();
        if (q) doPlaylistImageSearch(q, (window as any)._playlistCoverSearchId);
    });
    const input = document.getElementById('cover-search-input');
    if (input) input.addEventListener('keydown', (e: any) => {
        if ((e as KeyboardEvent).key !== 'Enter' || !(window as any)._playlistCoverSearchActive) return;
        const q = ((e.target as HTMLInputElement).value || '').trim();
        if (q) doPlaylistImageSearch(q, (window as any)._playlistCoverSearchId);
    });
})();

export function openPlaylistEditModal(playlistId: number): void {
    const modal = document.getElementById('playlist-edit-modal') as HTMLElement;
    if (!modal) return;
    const nameInput = document.getElementById('playlist-edit-name') as HTMLInputElement;
    const urlInput = document.getElementById('playlist-edit-url') as HTMLInputElement;

    let color = '';
    _playlists.forEach((p: any) => { if (p.id === playlistId) color = p.color || ''; });

    (window as any)._playlistCoverSearchActive = true;
    (window as any)._playlistCoverSearchId = playlistId;

    nameInput.value = '';
    urlInput.value = '';
    nameInput.focus();

    resolveJson(bridge.getPlaylists(), []).then((pls: any[]) => {
        const pl = pls.find((p: any) => p.id === playlistId);
        if (!pl) return;
        color = pl.color || '';
        nameInput.value = pl.name || '';
        const hasCover = pl.cover_art_path && pl.cover_art_path !== 'not-found';
        if (hasCover) {
            updatePlaylistEditPreview(pl.cover_art_path, color);
        } else {
            updatePlaylistEditPreview('', color);
        }
    });

    const close = () => {
        modal.style.display = 'none';
        (window as any)._playlistCoverSearchActive = false;
        (window as any)._playlistCoverSearchId = 0;
    };

    document.getElementById('playlist-edit-close')!.onclick = close;
    document.getElementById('playlist-edit-cancel')!.onclick = close;
    modal.onmousedown = (e) => { if (e.target === modal) close(); };

    document.getElementById('playlist-edit-save')!.onclick = () => {
        const name = nameInput.value.trim();
        if (name) bridge.renamePlaylist(playlistId, name);
        close();
        document.dispatchEvent(new Event('playlists-changed'));
        renderDetail(playlistId);
    };

    document.getElementById('playlist-edit-browse-img')!.onclick = async () => {
        try {
            const p: any = bridge.pickPlaylistCover(playlistId);
            const path = p && typeof p.then === 'function' ? await p : p;
            if (path) {
                updatePlaylistEditPreview(path, '');
                renderDetail(playlistId);
            }
        } catch (_) {}
    };

    document.getElementById('playlist-edit-download')!.onclick = async () => {
        const url = urlInput.value.trim();
        if (!url) return;
        const path = await applyPlaylistImage(playlistId, url);
        if (path) {
            updatePlaylistEditPreview(path, '');
            urlInput.value = '';
            renderDetail(playlistId);
        }
    };

    document.getElementById('playlist-edit-remove')!.onclick = () => {
        bridge.clearPlaylistCover(playlistId);
        updatePlaylistEditPreview('', color);
        renderDetail(playlistId);
    };

    document.getElementById('playlist-edit-search-img')!.onclick = () => {
        const query = (nameInput.value.trim() || 'playlist') + ' playlist cover art';
        doPlaylistImageSearch(query, playlistId);
    };

    modal.style.display = 'flex';
}
