// ── SPA Router ──
// Hash-based routing: #/home, #/tracks, #/editor, etc.

import { focusPageSearch } from './library-ui.js';
import { initTracks, pauseTracksView, renderTracks } from './tracks.js';
import * as bridge from './bridge.js';

let _currentRoute = null;
let _editorInitialized = false;
let _tracksInitialized = false;
let _homeInitialized = false;
let _metadataInitialized = false;
let _artistsInitialized = false;
let _albumsInitialized = false;
let _playlistsInitialized = false;
let _favoritesInitialized = false;
let _visualizerInitialized = false;
let _audiobooksInitialized = false;
let _convertInitialized = false;

// Session-scoped per-section scroll positions, keyed by section id
// (so '', '/', '/home' all share the home position).
const _scrollCache = {};
// Sections the user has visited this session (for first-visit search focus).
const _visitedSections = new Set();

const SECTIONS = {
    '':            'section-home',
    '/':           'section-home',
    '/home':       'section-home',
    '/favorites':  'section-favorites',
    '/visualizer': 'section-visualizer',
    '/tracks':     'section-tracks',
    '/artists':    'section-artists',
    '/albums':     'section-albums',
    '/playlists':  'section-playlists',
    '/audiobooks': 'section-audiobooks',
    '/radio':      'section-radio',
    '/discs':      'section-discs',
    '/metadata':   'section-metadata',
    '/convert':    'section-convert',
    '/editor':     'section-editor',
};

// Full-width sections that live outside #library-content
const FULL_WIDTH_SECTIONS = new Set([
    'section-editor', 'section-visualizer',
]);

// Callbacks for section enter/leave
const _onEnter = {};
const _onLeave = {};

export function onSectionEnter(route, cb) {
    _onEnter[route] = cb;
}

export function onSectionLeave(route, cb) {
    _onLeave[route] = cb;
}

const _refreshHome = () => {
    import('./src/ui/home-ui.js').then(m => {
        if (typeof m.refreshMostPlayedCards === 'function') {
            m.refreshMostPlayedCards();
        }
    }).catch(() => {});
};
_onEnter['/'] = _refreshHome;
_onEnter[''] = _refreshHome;
_onEnter['/home'] = _refreshHome;

// Handle "Edit Lyrics" navigation - load audio + auto-detect or search
_onEnter['/editor'] = async (params) => {
    const songId = params.get('song');
    if (!songId) {
        // Only offer to resume unsaved editor work on the FIRST editor visit of
        // this app session (crash/force-close recovery). Re-entering later
        // (e.g. Cancel on the close guard) already has the editor state loaded,
        // so prompting again would be redundant.
        if (!_editorInitialized) {
            import('./src/ui/editor-ui.js').then(m => {
                if (typeof m.promptEditorResumeIfNeeded === 'function') m.promptEditorResumeIfNeeded();
            });
        }
        return;
    }
    const sid = parseInt(songId, 10);
    const bridge = await import('./bridge.js');
    const lib = bridge.getLibrary();
    const raw = (lib && typeof lib.then === 'function') ? await lib : lib;
    const songs = JSON.parse(raw || '[]');
    const song = songs.find(s => s.id === sid);
    if (!song) return;

    // Save the previously playing track so reset can restore it
    const { getState } = await import('./src/player/store.ts');
    const currentTrack = getState().track;
    const radioActive = document.body.classList.contains('radio-active');
    let audiobookActive = false;
    try {
        const { getAudiobookState } = await import('./src/player/audiobook-queue.ts');
        audiobookActive = getAudiobookState().mode === 'playing';
    } catch (_) {}
    let cdActive = false;
    try {
        const { getCdState } = await import('./src/player/cd-store.ts');
        cdActive = getCdState().playerActive;
    } catch (_) {}
    const sameTrack = !radioActive && !audiobookActive && !cdActive &&
        !!currentTrack && currentTrack.path === song.file_path;
    if (currentTrack && currentTrack.path !== song.file_path) {
        window._previousTrack = currentTrack;
    }

    const svc = await import('./src/player/service.ts');
    const { skipAutoAdvance } = await import('./src/player/bridge-adapter.js');
    skipAutoAdvance();
    if (sameTrack) {
        // Entering the editor for the song that is already playing must not
        // reload the player. Keep the current position and play/pause state.
        bridge.setEditorMode(true, song.file_path);
    } else {
        svc.updateTrackMeta(song.artist || '', song.album || '');
        svc.updateTrackArt(song.cover_art_path || '');
        svc.loadTrack(song.file_path, false, true);
        bridge.setEditorMode(true, song.file_path);
    }
    window._nativeAudioPath = song.file_path;

    // Decode audio for waveform rendering
    const fetchUrl = '/local' + song.file_path.split('/').map(s => encodeURIComponent(s)).join('/');
    fetch(fetchUrl).then(r => r.arrayBuffer()).then(buf => {
        import('./init.js').then(m => m.decodeAudioForWaveform(buf));
    }).catch(() => {});

    const state = await import('./state.js');
    const prevAudio = state.S.audioFullname;
    state.S.audioFilename = song.artist ? (song.artist + ' - ' + song.title) : (song.title || song.file_path.split('/').pop());
    state.S.audioFullname = song.file_path.split('/').pop();
    state.S.originalFilename = state.S.audioFilename;

    // If the editor currently holds a DIFFERENT song's lyrics (stale state
    // from a previous edit or a manual load), clear it so the route song's
    // lyrics are the only thing on screen. Without this, navigating to a song
    // with no sidecar lyrics leaves the previous song's lines in the timeline.
    const audioBase = song.file_path.split('/').pop();
    if (prevAudio && prevAudio !== audioBase && (state.S.lines || []).length) {
        state.S.lines = [];
        state.S.dirty = false;
        state.S.originalFilename = state.S.audioFilename;
        const { renderTimeline } = await import('./script.js').catch(() => ({ renderTimeline: null }));
        if (renderTimeline) renderTimeline();
    }

    // If the lyrics panel already has content loaded for THIS song (e.g. user
    // sent ARL from the panel), use it directly instead of re-scanning sidecar
    // files. Passing the route song guards against stale panel content from a
    // previously-loaded track (the new track may not have propagated to the
    // panel state yet when we get here).
    const { getPanelLyricsContent } = await import('./src/ui/lyrics-overlay.ts');
    const panelContent = getPanelLyricsContent(song);
    if (panelContent) {
        const { processImportedContent } = await import('./import-export.js');
        processImportedContent(panelContent.content, panelContent.format);
    } else {
        bridge.findLyricsForAudio(song.file_path, (lyricsPath) => {
            // processImportedContent (via loadLyricsFromPath) marks the loaded
            // lyrics as the clean baseline, so no markClean is needed here.
            if (lyricsPath) {
                import('./init.js').then(m => m.loadLyricsFromPath(lyricsPath));
            } else {
                import('./import-export.js').then(m => m.showLRCLibModal());
            }
        });
    }
};

_onLeave['/editor'] = async () => {
    const { resetAutoAdvance } = await import('./src/player/bridge-adapter.js');
    const bridge = await import('./bridge.js');
    resetAutoAdvance();
    bridge.setEditorMode(false, "");
    // Persist the working session (with its dirty flag) before leaving the
    // editor - SPA navigation doesn't fire beforeunload.
    import('./state.js').then(m => m.flushSession());
};

_onLeave['/tracks'] = () => {
    pauseTracksView();
};

_onLeave['/audiobooks'] = () => {
    import('./src/ui/book-reader.ts').then(async (reader) => {
        const bookId = reader.leaveBookReader();
        if (!bookId) return;
        const ui = await import('./src/ui/audiobooks-ui.ts');
        ui.showBookDetail(bookId);
    }).catch(() => {});
};

_onLeave['/visualizer'] = () => {
    import('./src/ui/visualizer.ts').then(m => m.destroyVisualizerPage());
};

_onLeave['/radio'] = () => {
    import('./src/ui/radio-browser.ts').then(m => {
        if (typeof m.stopRadioScrollListener === 'function') m.stopRadioScrollListener();
        if (typeof m.hideRadioOfflineOverlay === 'function') m.hideRadioOfflineOverlay();
    });
};

_onEnter['/radio'] = () => {
    import('./src/ui/radio-browser.ts').then(m => {
        if (typeof m.initRadioSection === 'function') m.initRadioSection();
        if (typeof m.refreshRadioOnlineState === 'function') m.refreshRadioOnlineState();
    });
    import('./src/ui/radio-panel.ts').then(m => {
        if (typeof m.mountRadioPanel === 'function') m.mountRadioPanel();
    });
};

export function getCurrentRoute() {
    return _currentRoute;
}

export function navigateTo(hash) {
    window.location.hash = hash;
}

// Sections that show the empty-library screen when there are no songs.
const MUSIC_LIBRARY_SECTIONS = new Set([
    'section-home', 'section-tracks', 'section-favorites', 'section-artists', 'section-albums',
    'section-playlists',
]);

// Guards against a stale async empty-library update applying to the wrong
// section: getSongCount() resolves asynchronously, so if the user navigates
// away before it resolves, the old route's result must not hide the new page.
let _emptyStateToken = 0;

export function updateEmptyLibraryState() {
    const emptyScreen = document.getElementById('empty-library-screen');
    if (!emptyScreen) return;
    if (!bridge.isReady()) return;
    const sectionId = SECTIONS[getCurrentRoute()] || SECTIONS[''];
    const token = ++_emptyStateToken;
    const lc = document.getElementById('library-content');
    Promise.resolve(bridge.getSongCount() || 0).then((count) => {
        if (token !== _emptyStateToken) return; // route changed since
        const isEmpty = (count || 0) === 0;
        if (isEmpty && MUSIC_LIBRARY_SECTIONS.has(sectionId)) {
            document.querySelectorAll('.app-section').forEach(el => { el.style.display = 'none'; });
            emptyScreen.style.display = 'flex';
            if (lc) lc.scrollTop = 0;
        } else {
            emptyScreen.style.display = 'none';
            const section = document.getElementById(sectionId);
            if (section) section.style.display = '';
        }
    });
}

document.addEventListener('bridge-ready', () => updateEmptyLibraryState());
document.addEventListener('library-songs-changed', () => updateEmptyLibraryState());

export function startRouter() {
    window.addEventListener('hashchange', handleRoute);
    handleRoute();
}

function parseHash() {
    const hash = window.location.hash || '#/';
    const [path, query] = hash.slice(1).split('?');
    const params = new URLSearchParams(query || '');
    return { path: path || '/', params };
}

function handleRoute() {
    const { path, params } = parseHash();
    const sectionId = SECTIONS[path] || SECTIONS[''];
    const prevRoute = _currentRoute;

    // Leave current section
    if (prevRoute && _onLeave[prevRoute]) {
        _onLeave[prevRoute]();
    }

    // Remember the previous section's scroll position (non-full-width only,
    // since #library-content is hidden for full-width sections).
    if (prevRoute) {
        const prevSectionId = SECTIONS[prevRoute];
        const prevContent = document.getElementById('library-content');
        if (prevSectionId && !FULL_WIDTH_SECTIONS.has(prevSectionId) && prevContent) {
            _scrollCache[prevSectionId] = prevContent.scrollTop;
        }
    }

    // Hide all sections
    document.querySelectorAll('.app-section').forEach(el => {
        el.style.display = 'none';
    });

    // Show target section
    const section = document.getElementById(sectionId);
    if (section) {
        section.style.display = '';
    }

    // Toggle #library-content visibility: hidden for full-width sections, visible otherwise
    const libraryContent = document.getElementById('library-content');
    if (libraryContent) {
        const isFullWidth = FULL_WIDTH_SECTIONS.has(sectionId);
        libraryContent.style.display = isFullWidth ? 'none' : '';
    }

    // Update sidebar active state
    const navSection = path === '/' || path === '' ? 'home' : path.slice(1);
    document.querySelectorAll('.library-nav-item').forEach(item => {
        item.classList.toggle('active', item.dataset.section === navSection);
    });

    _currentRoute = path;

    // Swap now-playing panel content for metadata page
    const libraryNowPlaying = document.getElementById('library-now-playing');
    const queueCount = document.getElementById('lmp-queue-count');
    const smartDj = document.querySelector('.lmp-smartdj');
    if (path === '/metadata') {
        if (libraryNowPlaying) libraryNowPlaying.style.display = 'none';
        if (queueCount) queueCount.style.display = 'none';
        if (smartDj) smartDj.style.display = 'none';
    } else {
        if (libraryNowPlaying) libraryNowPlaying.style.display = '';
        if (queueCount) queueCount.style.display = '';
        if (smartDj) smartDj.style.display = '';
    }

    // Toggle the metadata-specific right-panel elements (track list, search,
    // and filter checkboxes). These live inside the persistent #now-playing-panel
    // so we have to explicitly show/hide them when entering/leaving /metadata.
    import('./src/ui/metadata-editor.ts').then(m => {
        m.setMetadataPanelVisible(path === '/metadata');
    });

    // Notify lyrics overlay of route change (handles editor/floating mode switch)
    import('./src/ui/lyrics-overlay.ts').then(m => {
        m.onRouteChange(path);
    });

    // Enter new section
    if (_onEnter[path]) {
        _onEnter[path](params);
    }

    // Auto-init sections on first visit
    if ((path === '/' || path === '' || path === '/home') && !_homeInitialized) {
        _homeInitialized = true;
        import('./src/ui/home-ui.js').then(m => m.mountHome());
    }

    if (path === '/tracks') {
        if (!_tracksInitialized) {
            _tracksInitialized = true;
            initTracks();
        } else {
            renderTracks();
        }
    }

    if (path === '/editor' && !_editorInitialized) {
        _editorInitialized = true;
        initEditorFromParams(params);
    }

    if (path === '/metadata') {
        const songId = params.get('song');
        const albumParam = params.get('album');
        const artistParam = params.get('artist');
        if (!_metadataInitialized) {
            _metadataInitialized = true;
            if (songId) {
                window._pendingMetadataSongId = parseInt(songId, 10);
            }
            if (albumParam) {
                window._pendingMetadataAlbum = albumParam;
                window._pendingMetadataAlbumArtist = artistParam || '';
                window._pendingMetadataAlbumSongId = songId ? parseInt(songId, 10) : 0;
            }
            import('./src/ui/metadata-editor.ts').then(m => m.initMetadataEditor());
        } else if (albumParam) {
            import('./src/ui/metadata-editor.ts').then(m => {
                m.selectAlbumInTab(artistParam || '', albumParam, songId ? parseInt(songId, 10) : 0);
            });
        } else if (songId) {
            import('./src/ui/metadata-editor.ts').then(m => {
                m.selectSongById(parseInt(songId, 10));
            });
        }
    }

    if (path === '/artists' && !_artistsInitialized) {
        _artistsInitialized = true;
        import('./src/ui/artists-ui.ts').then(m => m.mountArtists());
    }

    if (path === '/albums' && !_albumsInitialized) {
        _albumsInitialized = true;
        import('./src/ui/albums-ui.ts').then(m => m.mountAlbums());
    } else if (_albumsInitialized && window._pendingAlbumSelect) {
        const pending = window._pendingAlbumSelect;
        delete window._pendingAlbumSelect;
        import('./src/ui/albums-ui.ts').then(_m => {
            if (window.__selectAlbum) window.__selectAlbum(pending.artist, pending.album);
        });
    }

    if (path === '/playlists' && !_playlistsInitialized) {
        _playlistsInitialized = true;
        import('./src/ui/playlists-ui.ts').then(m => m.mountPlaylists());
    }

    if (path === '/favorites' && !_favoritesInitialized) {
        _favoritesInitialized = true;
        import('./favorites.js').then(m => m.initFavorites());
    }

    if (path === '/visualizer') {
        const vizImportStart = performance.now();
        console.log('[aria-player][NavPerf] visualizer import start');
        import('./src/ui/visualizer.ts').then(m => {
            console.log(`[aria-player][NavPerf] visualizer import: ${(performance.now() - vizImportStart).toFixed(1)}ms`);
            const initStart = performance.now();
            m.initVisualizerPage();
            console.log(`[aria-player][NavPerf] visualizer init call: ${(performance.now() - initStart).toFixed(1)}ms`);
        });
    }

    if (path === '/audiobooks' && !_audiobooksInitialized) {
        _audiobooksInitialized = true;
        import('./src/ui/audiobooks-ui.ts').then(m => m.mountAudiobooks());
    }

    if (path === '/convert' && !_convertInitialized) {
        _convertInitialized = true;
        import('./src/ui/convert-ui.ts').then(m => m.mountConvert());
    }

    if (path === '/discs') {
        import('./src/ui/cd-ui.ts').then(m => m.mountDiscs());
    }

    // First visit to a searchable page: focus its search box so the user can
    // start typing right away. (focusPageSearch retries for async-built inputs.)
    if (!_visitedSections.has(sectionId)) {
        _visitedSections.add(sectionId);
        focusPageSearch(navSection);
    }

    // Restore the target section's remembered scroll position. Runs after the
    // current frame so lazy-initialized sections have been laid out; first
    // visits fall back to the top (0), matching the old behavior.
    requestAnimationFrame(() => {
        const lc = document.getElementById('library-content');
        if (lc && lc.style.display !== 'none') {
            lc.scrollTop = _scrollCache[sectionId] ?? 0;
        }
    });

    updateEmptyLibraryState();
}

async function initEditorFromParams(params) {
    const songId = params.get('song');
    if (songId) {
        window._pendingSongId = parseInt(songId, 10);
    }
}
