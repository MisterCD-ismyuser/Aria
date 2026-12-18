import * as bridge from '../../bridge.js';
import * as config from '../../config.js';
import { buildContextMenuItems } from './album-detail.js';
import { showContextMenu } from './context-menu.js';
import { localUrlVersioned } from './shared.js';
import {
    playNow,
    playNext,
    addToQueueAction,
    startSmartDjAction,
} from '../../src/player/queue-actions.ts';

let _songs = [];
let _index = 0;
let _timer = null;
let _paused = false;

let _mostPlayed = [];
let _mpOffset = 0;
let _mpStep = 0;

let _recentlyPlayed = [];
let _rpOffset = 0;

let _randomSongs = [];
let _exOffset = 0;

let _moodGenres = [];
let _moodOffset = 0;

let _favoriteSongs = [];
let _fsOffset = 0;

let _rediscoverSongs = [];

let _favoriteStations = [];
let _stationOffset = 0;

const _renderedSections = new Set();

const CARD_GAP = 12;
const MP_CARD_W = [0, 140, 180, 220];
const BANNER_SIZES = [0, 180, 230, 280];

function getCardW() {
    const size = config.get('card_size', 2);
    return MP_CARD_W[size] || 180;
}

function getBannerSize() {
    const size = config.get('card_size', 2);
    return BANNER_SIZES[size] || 230;
}

export function mountHome() {
    const section = document.getElementById('section-home');
    if (!section) return;
    section.innerHTML = buildTemplate();

    // Wire lightweight home sections listeners once
    if (!window._homeSectionsWired) {
        window._homeSectionsWired = true;
        document.addEventListener('home-sections-visibility-changed', function() {
            var arr = config.get('home_sections', DEFAULT_HOME_SECTIONS);
            var vis = {};
            arr.forEach(function(id) { vis[id] = true; });
            var cardW = getCardW();
            ALL_HOME_SECTIONS.forEach(function(id) {
                var el = section.querySelector('[data-section-id="' + id + '"]');
                if (!el) return;
                var wasHidden = el.style.display === 'none';
                el.style.display = vis[id] ? '' : 'none';
                if (vis[id] && wasHidden && !_renderedSections.has(id)) {
                    var row = section.querySelector('#' + id + '-row');
                    if (row) {
                        if (id === 'most_played') renderMostPlayedCards(row, cardW);
                        else if (id === 'recently_played') renderRecentlyPlayedCards(row, cardW);
                        else if (id === 'explore') renderExploreCards(row, cardW);
                        else if (id === 'favorite_songs') renderFavoriteSongsCards(row, cardW);
                        else if (id === 'favorite_stations') renderFavoriteStationsCards(row, cardW);
                        else if (id === 'rediscover') renderRediscoverCards(row, cardW);
                        else if (id === 'moods') loadMoodGenres().then(function() { renderMoodCards(row, cardW); });
                        _renderedSections.add(id);
                        updateRediscoverVisibility(section);
                    }
                }
            });
        });
        document.addEventListener('home-sections-reordered', function(e) {
            var order = e.detail || config.get('home_sections', DEFAULT_HOME_SECTIONS);
            var container = section.firstElementChild;
            if (!container) { section.innerHTML = buildTemplate(); loadData(section); return; }
            var prev = null;
            order.concat('__unchecked__').forEach(function(id) {
                if (id === '__unchecked__') {
                    ALL_HOME_SECTIONS.forEach(function(uid) {
                        if (order.indexOf(uid) !== -1) return;
                        var el = container.querySelector('[data-section-id="' + uid + '"]');
                        if (el) {
                            if (prev) prev.parentNode.insertBefore(el, prev.nextSibling);
                            else container.insertBefore(el, container.firstChild);
                            el.style.display = 'none';
                            prev = el;
                        }
                    });
                    return;
                }
                var el = container.querySelector('[data-section-id="' + id + '"]');
                if (el) {
                    if (prev) prev.parentNode.insertBefore(el, prev.nextSibling);
                    else container.insertBefore(el, container.firstChild);
                    el.style.display = '';
                    prev = el;
                }
            });
            updateRediscoverVisibility(section);
        });
    }

    // Don't render content until the browser is fully initialized
    // (QWebEngineView.loadFinished has fired and GPU/renderer are ready)
    function startLoad() {
        if (bridge.isReady()) {
            loadData(section);
        } else {
            document.addEventListener('bridge-ready', () => loadData(section), { once: true });
        }
    }

    if (window._pageReady) {
        startLoad();
    } else {
        document.addEventListener('page-ready', startLoad, { once: true });
    }
}

export function hideLoadingScreen() {
    const loadingScreen = document.getElementById('loading-screen');
    if (!loadingScreen) return;
    // Don't fade until the theme has been applied, otherwise the plain black
    // splash would reveal the un-themed app. The theme is applied at boot
    // (applyThemeImmediate) or on bridge-ready, which also themes the splash.
    if (!window._ariaThemeApplied) {
        setTimeout(hideLoadingScreen, 25);
        return;
    }
    loadingScreen.classList.add('fade-out');
    setTimeout(() => loadingScreen.remove(), 500);
}

function ensureRediscoverVisible() {
    if (config.get('home_rediscover_seen', false) === true) return;
    var all = config.get('home_sections_all', null);
    var visible = config.get('home_sections', null);
    if (Array.isArray(all) && all.indexOf('rediscover') === -1) {
        all.push('rediscover');
        config.set('home_sections_all', all);
    }
    if (Array.isArray(visible) && visible.indexOf('rediscover') === -1) {
        visible.push('rediscover');
        config.set('home_sections', visible);
    }
    config.set('home_rediscover_seen', true);
    config.save();
}

function updateRediscoverVisibility(host) {
    if (!host) return;
    var el = host.querySelector('[data-section-id="rediscover"]');
    if (!el) return;
    var visible = config.get('home_sections', DEFAULT_HOME_SECTIONS);
    var enabled = Array.isArray(visible) && visible.indexOf('rediscover') !== -1;
    el.style.display = enabled && _rediscoverSongs.length >= 5 ? '' : 'none';
}

async function loadData(host) {
    ensureRediscoverVisible();
    try {
        const result = bridge.getHomeBanner();
        const bannerJson = (result && typeof result.then === 'function') ? await result : result;
        _songs = JSON.parse(bannerJson || '[]');
    } catch (_) { _songs = []; }

    try {
        const result = bridge.getMostPlayed();
        const mpJson = (result && typeof result.then === 'function') ? await result : result;
        _mostPlayed = JSON.parse(mpJson || '[]');
        if (config.get("hide_broken_heart", false)) {
            _mostPlayed = _mostPlayed.filter(s => s.rating !== 1);
        }
    } catch (_) { _mostPlayed = []; }

    try {
        const result = bridge.getRecentlyPlayed();
        const rpJson = (result && typeof result.then === 'function') ? await result : result;
        _recentlyPlayed = JSON.parse(rpJson || '[]');
        if (config.get("hide_broken_heart", false)) {
            _recentlyPlayed = _recentlyPlayed.filter(s => s.rating !== 1);
        }
    } catch (_) { _recentlyPlayed = []; }

    if (!_randomSongs.length) {
        try {
            const result = bridge.getRandomSongs();
            const exJson = (result && typeof result.then === 'function') ? await result : result;
            _randomSongs = JSON.parse(exJson || '[]');
            if (config.get("hide_broken_heart", false)) {
                _randomSongs = _randomSongs.filter(s => s.rating !== 1);
            }
        } catch (_) { _randomSongs = []; }
    }

    // Fetch favorite songs
    try {
        const result = bridge.getFavoriteSongs();
        const fsJson = (result && typeof result.then === 'function') ? await result : result;
        _favoriteSongs = JSON.parse(fsJson || '[]');
    } catch (_) { _favoriteSongs = []; }

    // Fetch favorite stations from the radio favorites store
    try {
        _favoriteStations = JSON.parse(await bridge.getRadioFavorites());
    } catch (_) { _favoriteStations = []; }

    try {
        const result = bridge.getRediscoverSongs();
        const rdJson = (result && typeof result.then === 'function') ? await result : result;
        _rediscoverSongs = JSON.parse(rdJson || '[]');
    } catch (_) { _rediscoverSongs = []; }

    // Wire banner arrows
    var sections = config.get('home_sections', DEFAULT_HOME_SECTIONS);
    host.querySelector('#home-prev').addEventListener('click', (e) => {
        e.stopPropagation();
        if (!_songs.length) return;
        _index = (_index - 1 + _songs.length) % _songs.length;
        stopScroll();
        renderBanner(host);
        startScroll(host);
    });
    host.querySelector('#home-next').addEventListener('click', (e) => {
        e.stopPropagation();
        if (!_songs.length) return;
        _index = (_index + 1) % _songs.length;
        stopScroll();
        renderBanner(host);
        startScroll(host);
    });

    if (_songs.length > 0) {
        _index = 0;
        wireBanner(host);
        renderBanner(host);
        startScroll(host);
    }

    // Wire scroller arrows for each row section
    const cardW = getCardW();
    sections.forEach(function(id) {
        if (id === 'banner' || id === 'moods') return;
        var row = host.querySelector('#' + id + '-row');
        if (!row) return;
        var prevBtn = host.querySelector('#' + id + '-prev');
        var nextBtn = host.querySelector('#' + id + '-next');
        if (!prevBtn || !nextBtn) return;

        // Render cards
        if (id === 'most_played') renderMostPlayedCards(row, cardW);
        else if (id === 'recently_played') renderRecentlyPlayedCards(row, cardW);
        else if (id === 'explore') renderExploreCards(row, cardW);
        else if (id === 'favorite_songs') renderFavoriteSongsCards(row, cardW);
        else if (id === 'favorite_stations') renderFavoriteStationsCards(row, cardW);
        else if (id === 'rediscover') renderRediscoverCards(row, cardW);
        _renderedSections.add(id);

        // Init offsets
        window[id + 'Offset'] = 0;

        // Wire arrows
        var step = cardW + CARD_GAP;
        var offset = 0;
        var updateScroller = function() {
            row.style.transform = 'translateX(-' + offset * step + 'px)';
        };
        prevBtn.addEventListener('click', function(e) {
            e.stopPropagation();
            var data = id === 'most_played' ? _mostPlayed :
                       id === 'recently_played' ? _recentlyPlayed :
                       id === 'explore' ? _randomSongs :
                       id === 'favorite_songs' ? _favoriteSongs :
                       id === 'favorite_stations' ? _favoriteStations :
                       id === 'rediscover' ? _rediscoverSongs :
                       id === 'moods' ? _moodGenres : [];
            offset = (offset - 1 + data.length) % Math.max(1, data.length);
            updateScroller();
        });
        nextBtn.addEventListener('click', function(e) {
            e.stopPropagation();
            var data = id === 'most_played' ? _mostPlayed :
                       id === 'recently_played' ? _recentlyPlayed :
                       id === 'explore' ? _randomSongs :
                       id === 'favorite_songs' ? _favoriteSongs :
                       id === 'favorite_stations' ? _favoriteStations :
                       id === 'rediscover' ? _rediscoverSongs :
                       id === 'moods' ? _moodGenres : [];
            offset = (offset + 1) % Math.max(1, data.length);
            updateScroller();
        });
        updateScroller();
    });
    updateRediscoverVisibility(host);

    // Moods loads async - wire after data arrives
    loadMoodGenres().then(function() {
        var moodRow = host.querySelector('#moods-row');
        if (moodRow) {
            renderMoodCards(moodRow, cardW);
            _renderedSections.add('moods');
            // Wire moods arrows if not already done (mood might not be in first pass)
            var moodPrev = host.querySelector('#moods-prev');
            var moodNext = host.querySelector('#moods-next');
            if (moodPrev && moodNext) {
                var moodStep = cardW + CARD_GAP;
                var moodOffset = 0;
                moodPrev.addEventListener('click', function(e) {
                    e.stopPropagation();
                    moodOffset = (moodOffset - 1 + _moodGenres.length) % Math.max(1, _moodGenres.length);
                    moodRow.style.transform = 'translateX(-' + moodOffset * moodStep + 'px)';
                });
                moodNext.addEventListener('click', function(e) {
                    e.stopPropagation();
                    moodOffset = (moodOffset + 1) % Math.max(1, _moodGenres.length);
                    moodRow.style.transform = 'translateX(-' + moodOffset * moodStep + 'px)';
                });
            }
        }
    });


    // Re-apply saved order now that config is loaded (buildTemplate may have run before config was ready)
    var savedAll = config.get('home_sections_all', null);
    var savedVis = config.get('home_sections', null);
    if (savedAll || savedVis) {
        var container = host.firstElementChild;
        if (container) {
            var fullOrder = savedAll || ALL_HOME_SECTIONS.slice();
            var visMap = {};
            if (savedVis) {
                savedVis.forEach(function(id) { visMap[id] = true; });
            } else {
                ALL_HOME_SECTIONS.forEach(function(id) { visMap[id] = true; });
            }
            var prev = null;
            fullOrder.forEach(function(id) {
                var el = container.querySelector('[data-section-id="' + id + '"]');
                if (!el) return;
                if (prev) prev.parentNode.insertBefore(el, prev.nextSibling);
                else container.insertBefore(el, container.firstChild);
                el.style.display = visMap[id] ? '' : 'none';
                prev = el;
            });
        }
    }
    updateRediscoverVisibility(host);

    // Wait until home is fully rendered before hiding the loading screen.
    // Artist images warm in the background (non-blocking, like albums).
    hideLoadingScreen();
    import('./artists-ui.ts').then(m => {
        m.preloadArtistImages().catch(() => {});
    }).catch(() => {});

    // Delegate artist/album link clicks on all song card rows
    var sections = config.get('home_sections', DEFAULT_HOME_SECTIONS);
    sections.forEach(function(id) {
        if (id === 'banner' || id === 'moods' || id === 'favorite_stations') return;
        var row = host.querySelector('#' + id + '-row');
        if (!row) return;
        row.addEventListener('click', function(e) {
            var link = e.target.closest('.track-link');
            if (!link) return;
            e.stopPropagation();
            var artist = link.dataset.artist;
            var album = link.dataset.album;
            if (album) {
                window._pendingAlbumSelect = { artist, album };
                window.location.hash = '/albums';
            } else if (artist) {
                window.location.hash = '/artists';
                setTimeout(function() { window.__selectArtist?.(artist); }, 100);
            }
        });
    });

    // Refresh most-played cards when songs change (cover art save, etc.)
    document.addEventListener('library-songs-changed', async () => {
        const cardW = getCardW();
        try {
            const result = bridge.getMostPlayed();
            const mpJson = (result && typeof result.then === 'function') ? await result : result;
            _mostPlayed = JSON.parse(mpJson || '[]');
            if (config.get("hide_broken_heart", false)) {
                _mostPlayed = _mostPlayed.filter(s => s.rating !== 1);
            }
        } catch (_) { _mostPlayed = []; }
        var mpRow = document.getElementById('most_played-row');
        if (mpRow) { renderMostPlayedCards(mpRow, cardW); _mpOffset = 0; }

        // Also refresh recently played
        try {
            const rpResult = bridge.getRecentlyPlayed();
            const rpJson = (rpResult && typeof rpResult.then === 'function') ? await rpResult : rpResult;
            _recentlyPlayed = JSON.parse(rpJson || '[]');
            if (config.get("hide_broken_heart", false)) {
                _recentlyPlayed = _recentlyPlayed.filter(s => s.rating !== 1);
            }
        } catch (_) { _recentlyPlayed = []; }
        var rpRow = document.getElementById('recently_played-row');
        if (rpRow) renderRecentlyPlayedCards(rpRow, cardW);

        // Refresh favorite songs
        try {
            const fsResult = bridge.getFavoriteSongs();
            const fsJson = (fsResult && typeof fsResult.then === 'function') ? await fsResult : fsResult;
            _favoriteSongs = JSON.parse(fsJson || '[]');
        } catch (_) { _favoriteSongs = []; }
        var fsRow = document.getElementById('favorite_songs-row');
        if (fsRow) renderFavoriteSongsCards(fsRow, cardW);

        // Refresh favorites stations
        try {
            _favoriteStations = JSON.parse(await bridge.getRadioFavorites());
        } catch (_) { _favoriteStations = []; }
        var stationRow = document.getElementById('favorite_stations-row');
        if (stationRow) renderFavoriteStationsCards(stationRow, cardW);

        try {
            const rdResult = bridge.getRediscoverSongs();
            const rdJson = (rdResult && typeof rdResult.then === 'function') ? await rdResult : rdResult;
            _rediscoverSongs = JSON.parse(rdJson || '[]');
        } catch (_) { _rediscoverSongs = []; }
        var rdRow = document.getElementById('rediscover-row');
        if (rdRow) renderRediscoverCards(rdRow, cardW);
        updateRediscoverVisibility(host);

        // Also refresh Moods
        await loadMoodGenres();
        var moodRow = document.getElementById('moods-row');
        if (moodRow) renderMoodCards(moodRow, cardW);

        // Refresh the scrolling banner (populates after a library scan)
        try {
            const bResult = bridge.getHomeBanner();
            const bJson = (bResult && typeof bResult.then === 'function') ? await bResult : bResult;
            _songs = JSON.parse(bJson || '[]');
        } catch (_) { _songs = []; }
        if (_songs.length > 0) {
            _index = 0;
            wireBanner(host);
            renderBanner(host);
            startScroll(host);
        } else {
            stopScroll();
        }

        // Refresh Explore
        try {
            const exResult = bridge.getRandomSongs();
            const exJson = (exResult && typeof exResult.then === 'function') ? await exResult : exResult;
            _randomSongs = JSON.parse(exJson || '[]');
            if (config.get("hide_broken_heart", false)) {
                _randomSongs = _randomSongs.filter(s => s.rating !== 1);
            }
        } catch (_) { _randomSongs = []; }
        var exRow = document.getElementById('explore-row');
        if (exRow) renderExploreCards(exRow, cardW);
    });
}

function renderMostPlayedCards(scrollerRow, cardW) {
    scrollerRow.innerHTML = '';
    for (const s of _mostPlayed) {
        const src = s.cover_art_path && s.cover_art_path !== 'not-found'
            ? localUrlVersioned(s.cover_art_path, s.cover_art_version)
            : '';
        const card = document.createElement('div');
        card.style.cssText = `flex:0 0 ${cardW}px; border-radius:8px; overflow:hidden; background:var(--bg-panel); content-visibility:auto; contain-intrinsic-size:0 ${cardW}px;`;
        card.title = `${s.artist || 'Unknown'} - ${s.title || 'Untitled'}`;
        card.innerHTML = `
            <div style="position:relative; width:${cardW}px; height:${cardW}px;">
                ${src
                    ? `<img src="${src}" loading="lazy" decoding="async" style="width:100%; height:100%; object-fit:cover; display:block;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">`
                    : ''}
                <div style="display:${src ? 'none' : 'flex'}; width:100%; height:100%; align-items:center; justify-content:center; background:var(--bg-panel);"><i class="album-icon"></i></div>
                <div class="mp-card-overlay" style="display:none; position:absolute; inset:0; background:rgba(0,0,0,0.5); flex-direction:column; align-items:center; justify-content:center; gap:12px;">
                    <button class="mp-play-now" title="Play Now" style="width:48px; height:48px; border-radius:50%; border:none; background:var(--accent); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(22px + var(--font-offset)); transition:transform 0.15s, box-shadow 0.15s;"><i class="fas fa-play" style="margin-left:2px;"></i></button>
                    <div style="display:flex; gap:10px;">
                        <button class="mp-card-btn" data-action="queue" title="Add to Queue" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-list"></i></button>
                        <button class="mp-card-btn" data-action="next" title="Play Next" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-forward-step"></i></button>
                        <button class="mp-card-btn" data-action="smartdj" title="Start Smart DJ" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-wand-magic-sparkles"></i></button>
                    </div>
                </div>
            </div>
            <div style="padding:8px 10px;">
                <div style="font-size: calc(12px + var(--font-offset)); font-weight:600; color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(s.title || 'Untitled')}</div>
                <div style="font-size: calc(11px + var(--font-offset)); color:var(--accent); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer;" class="track-link" data-artist="${escHtml(s.artist || '')}">${escHtml(s.artist || 'Unknown')}</div>
                ${s.album ? `<div style="font-size: calc(10px + var(--font-offset)); color:var(--text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer;" class="track-link" data-album="${escHtml(s.album)}" data-artist="${escHtml(s.artist || '')}">${escHtml(s.album)}</div>` : ''}
            </div>`;

        const overlay = card.querySelector('.mp-card-overlay');
        card.addEventListener('mouseenter', () => { overlay.style.display = 'flex'; });
        card.addEventListener('mouseleave', () => { overlay.style.display = 'none'; });

        overlay.querySelector('.mp-play-now').addEventListener('click', (e) => {
            e.stopPropagation();
            if (!s.file_path) return;
            playNow([s]);
        });
        overlay.querySelector('[data-action="queue"]').addEventListener('click', (e) => {
            e.stopPropagation();
            addToQueueAction([s]);
        });
        overlay.querySelector('[data-action="next"]').addEventListener('click', (e) => {
            e.stopPropagation();
            if (!s.file_path) return;
            playNext([s]);
        });
        overlay.querySelector('[data-action="smartdj"]').addEventListener('click', (e) => {
            e.stopPropagation();
            startSmartDjAction([s], 'clicked');
        });

        card.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            if (!s.file_path) return;
            showContextMenu(buildContextMenuItems(s), e.clientX, e.clientY);
        });

        card.__ariaSong = s;
        card.draggable = true;
        card.addEventListener('dragstart', (e) => {
            e.dataTransfer.effectAllowed = 'copy';
            const json = JSON.stringify({
                id: s.id || 0,
                file_path: s.file_path,
                title: s.title || '',
                artist: s.artist || '',
                album: s.album || '',
                cover_art_path: s.cover_art_path || '',
            });
            e.dataTransfer.setData('application/aria-song', json);
            e.dataTransfer.setData('text/plain', json); window.__lastDragData = json;
        });

        scrollerRow.appendChild(card);
    }
}

function renderRecentlyPlayedCards(rpRow, cardW) {
    rpRow.innerHTML = '';
    if (!_recentlyPlayed.length) {
        rpRow.innerHTML = `<div style="padding:24px; font-size: calc(14px + var(--font-offset)); color:var(--text-muted); text-align:center; width:100%;">Listen to some songs and they'll show up here.</div>`;
        return;
    }
    for (const s of _recentlyPlayed) {
        const src = s.cover_art_path && s.cover_art_path !== 'not-found'
            ? localUrlVersioned(s.cover_art_path, s.cover_art_version)
            : '';
        const card = document.createElement('div');
        card.style.cssText = `flex: 0 0 ${cardW}px; border-radius:8px; overflow:hidden; background:var(--bg-panel); content-visibility:auto; contain-intrinsic-size:0 ${cardW}px;`;
        card.title = `${s.artist || 'Unknown'} - ${s.title || 'Untitled'}`;
        card.innerHTML = `
            <div style="position:relative; width:${cardW}px; height:${cardW}px;">
                ${src
                    ? `<img src="${src}" loading="lazy" decoding="async" style="width:100%; height:100%; object-fit:cover; display:block;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">`
                    : ''}
                <div style="display:${src ? 'none' : 'flex'}; width:100%; height:100%; align-items:center; justify-content:center; background:var(--bg-panel);"><i class="album-icon"></i></div>
                <div class="rp-card-overlay" style="display:none; position:absolute; inset:0; background:rgba(0,0,0,0.5); flex-direction:column; align-items:center; justify-content:center; gap:12px;">
                    <button class="rp-play-now" title="Play Now" style="width:48px; height:48px; border-radius:50%; border:none; background:var(--accent); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(22px + var(--font-offset)); transition:transform 0.15s, box-shadow 0.15s;"><i class="fas fa-play" style="margin-left:2px;"></i></button>
                    <div style="display:flex; gap:10px;">
                        <button class="rp-card-btn" data-action="queue" title="Add to Queue" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-list"></i></button>
                        <button class="rp-card-btn" data-action="next" title="Play Next" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-forward-step"></i></button>
                        <button class="rp-card-btn" data-action="smartdj" title="Start Smart DJ" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-wand-magic-sparkles"></i></button>
                    </div>
                </div>
            </div>
            <div style="padding:8px 10px;">
                <div style="font-size: calc(12px + var(--font-offset)); font-weight:600; color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(s.title || 'Untitled')}</div>
                <div style="font-size: calc(11px + var(--font-offset)); color:var(--accent); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer;" class="track-link" data-artist="${escHtml(s.artist || '')}">${escHtml(s.artist || 'Unknown')}</div>
                ${s.album ? `<div style="font-size: calc(10px + var(--font-offset)); color:var(--text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer;" class="track-link" data-album="${escHtml(s.album)}" data-artist="${escHtml(s.artist || '')}">${escHtml(s.album)}</div>` : ''}
            </div>`;

        const overlay = card.querySelector('.rp-card-overlay');
        card.addEventListener('mouseenter', () => { overlay.style.display = 'flex'; });
        card.addEventListener('mouseleave', () => { overlay.style.display = 'none'; });

        overlay.querySelector('.rp-play-now').addEventListener('click', (e) => {
            e.stopPropagation();
            if (!s.file_path) return;
            playNow([s]);
        });
        overlay.querySelector('[data-action="queue"]').addEventListener('click', (e) => {
            e.stopPropagation();
            addToQueueAction([s]);
        });
        overlay.querySelector('[data-action="next"]').addEventListener('click', (e) => {
            e.stopPropagation();
            if (!s.file_path) return;
            playNext([s]);
        });
        overlay.querySelector('[data-action="smartdj"]').addEventListener('click', (e) => {
            e.stopPropagation();
            startSmartDjAction([s], 'clicked');
        });

        card.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            if (!s.file_path) return;
            showContextMenu(buildContextMenuItems(s), e.clientX, e.clientY);
        });

        card.__ariaSong = s;
        card.draggable = true;
        card.addEventListener('dragstart', (e) => {
            e.dataTransfer.effectAllowed = 'copy';
            const json = JSON.stringify({
                id: s.id || 0,
                file_path: s.file_path,
                title: s.title || '',
                artist: s.artist || '',
                album: s.album || '',
                cover_art_path: s.cover_art_path || '',
            });
            e.dataTransfer.setData('application/aria-song', json);
            e.dataTransfer.setData('text/plain', json); window.__lastDragData = json;
        });

        rpRow.appendChild(card);
    }
}

function renderExploreCards(exRow, cardW) {
    exRow.innerHTML = '';
    if (!_randomSongs.length) {
        exRow.innerHTML = `<div style="padding:24px; font-size: calc(14px + var(--font-offset)); color:var(--text-muted); text-align:center; width:100%;">Add some songs to your library to explore.</div>`;
        return;
    }
    for (const s of _randomSongs) {
        const src = s.cover_art_path && s.cover_art_path !== 'not-found'
            ? localUrlVersioned(s.cover_art_path, s.cover_art_version)
            : '';
        const card = document.createElement('div');
        card.style.cssText = `flex: 0 0 ${cardW}px; border-radius:8px; overflow:hidden; background:var(--bg-panel); content-visibility:auto; contain-intrinsic-size:0 ${cardW}px;`;
        card.title = `${s.artist || 'Unknown'} - ${s.title || 'Untitled'}`;
        card.innerHTML = `
            <div style="position:relative; width:${cardW}px; height:${cardW}px;">
                ${src
                    ? `<img src="${src}" loading="lazy" decoding="async" style="width:100%; height:100%; object-fit:cover; display:block;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">`
                    : ''}
                <div style="display:${src ? 'none' : 'flex'}; width:100%; height:100%; align-items:center; justify-content:center; background:var(--bg-panel);"><i class="album-icon"></i></div>
                <div class="ex-card-overlay" style="display:none; position:absolute; inset:0; background:rgba(0,0,0,0.5); flex-direction:column; align-items:center; justify-content:center; gap:12px;">
                    <button class="ex-play-now" title="Play Now" style="width:48px; height:48px; border-radius:50%; border:none; background:var(--accent); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(22px + var(--font-offset)); transition:transform 0.15s, box-shadow 0.15s;"><i class="fas fa-play" style="margin-left:2px;"></i></button>
                    <div style="display:flex; gap:10px;">
                        <button class="ex-card-btn" data-action="queue" title="Add to Queue" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-list"></i></button>
                        <button class="ex-card-btn" data-action="next" title="Play Next" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-forward-step"></i></button>
                        <button class="ex-card-btn" data-action="smartdj" title="Start Smart DJ" style="width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.15); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(13px + var(--font-offset)); transition:background 0.15s;"><i class="fas fa-wand-magic-sparkles"></i></button>
                    </div>
                </div>
            </div>
            <div style="padding:8px 10px;">
                <div style="font-size: calc(12px + var(--font-offset)); font-weight:600; color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(s.title || 'Untitled')}</div>
                <div style="font-size: calc(11px + var(--font-offset)); color:var(--accent); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer;" class="track-link" data-artist="${escHtml(s.artist || '')}">${escHtml(s.artist || 'Unknown')}</div>
                ${s.album ? `<div style="font-size: calc(10px + var(--font-offset)); color:var(--text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer;" class="track-link" data-album="${escHtml(s.album)}" data-artist="${escHtml(s.artist || '')}">${escHtml(s.album)}</div>` : ''}
            </div>`;

        const overlay = card.querySelector('.ex-card-overlay');
        card.addEventListener('mouseenter', () => { overlay.style.display = 'flex'; });
        card.addEventListener('mouseleave', () => { overlay.style.display = 'none'; });

        overlay.querySelector('.ex-play-now').addEventListener('click', (e) => {
            e.stopPropagation();
            if (!s.file_path) return;
            playNow([s]);
        });
        overlay.querySelector('[data-action="queue"]').addEventListener('click', (e) => {
            e.stopPropagation();
            addToQueueAction([s]);
        });
        overlay.querySelector('[data-action="next"]').addEventListener('click', (e) => {
            e.stopPropagation();
            if (!s.file_path) return;
            playNext([s]);
        });
        overlay.querySelector('[data-action="smartdj"]').addEventListener('click', (e) => {
            e.stopPropagation();
            startSmartDjAction([s], 'clicked');
        });

        card.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            if (!s.file_path) return;
            showContextMenu(buildContextMenuItems(s), e.clientX, e.clientY);
        });

        card.__ariaSong = s;
        card.draggable = true;
        card.addEventListener('dragstart', (e) => {
            e.dataTransfer.effectAllowed = 'copy';
            const json = JSON.stringify({
                id: s.id || 0,
                file_path: s.file_path,
                title: s.title || '',
                artist: s.artist || '',
                album: s.album || '',
                cover_art_path: s.cover_art_path || '',
            });
            e.dataTransfer.setData('application/aria-song', json);
            e.dataTransfer.setData('text/plain', json); window.__lastDragData = json;
        });

        exRow.appendChild(card);
    }
}

function renderFavoriteSongsCards(row, cardW) {
    row.innerHTML = '';
    if (!_favoriteSongs.length) {
        row.innerHTML = '<div style="padding:24px; font-size: calc(14px + var(--font-offset)); color:var(--text-muted); text-align:center; width:100%;">No favorite songs yet. Tap the heart icon on songs you love.</div>';
        return;
    }
    for (const s of _favoriteSongs) {
        const src = s.cover_art_path && s.cover_art_path !== 'not-found'
            ? localUrlVersioned(s.cover_art_path, s.cover_art_version)
            : '';
        const card = document.createElement('div');
        card.style.cssText = `flex:0 0 ${cardW}px; border-radius:8px; overflow:hidden; background:var(--bg-panel); content-visibility:auto; contain-intrinsic-size:0 ${cardW}px;`;
        card.title = `${s.artist || 'Unknown'} - ${s.title || 'Untitled'}`;
        card.innerHTML = `
            <div style="position:relative; width:${cardW}px; height:${cardW}px;">
                ${src ? `<img src="${src}" loading="lazy" decoding="async" style="width:100%; height:100%; object-fit:cover; display:block;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">` : ''}
                <div style="display:${src ? 'none' : 'flex'}; width:100%; height:100%; align-items:center; justify-content:center; color:var(--accent); font-size: calc(32px + var(--font-offset)); background:var(--bg-panel);"><i class="fas fa-heart"></i></div>
            </div>
            <div style="padding:8px 10px;">
                <div style="font-size: calc(12px + var(--font-offset)); font-weight:600; color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(s.title || 'Untitled')}</div>
                <div style="font-size: calc(11px + var(--font-offset)); color:var(--accent); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(s.artist || 'Unknown')}</div>
            </div>`;
        card.addEventListener('click', function() {
            if (s.file_path) playNow([s]);
        });
        row.appendChild(card);
    }
}

function renderFavoriteStationsCards(row, cardW) {
    row.innerHTML = '';
    if (!_favoriteStations.length) {
        row.innerHTML = '<div style="padding:24px; font-size: calc(14px + var(--font-offset)); color:var(--text-muted); text-align:center; width:100%;">No favorite stations yet. Browse the Radio page to add some.</div>';
        return;
    }
    for (const st of _favoriteStations) {
        const card = document.createElement('div');
        card.style.cssText = `flex:0 0 ${cardW}px; border-radius:8px; overflow:hidden; background:var(--bg-panel); cursor:pointer; content-visibility:auto; contain-intrinsic-size:0 ${cardW}px;`;
        const logo = st.favicon || '';
        card.innerHTML = `
            <div style="width:${cardW}px; height:${cardW}px; display:flex; align-items:center; justify-content:center; background:var(--bg-dark);">
                ${logo ? `<img src="${logo}" loading="lazy" decoding="async" style="max-width:60%; max-height:60%; object-fit:contain;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">` : ''}
                <div style="display:${logo ? 'none' : 'flex'}; align-items:center; justify-content:center; color:var(--accent); font-size: calc(28px + var(--font-offset));"><i class="fas fa-tower-broadcast"></i></div>
            </div>
            <div style="padding:8px 10px;">
                <div style="font-size: calc(12px + var(--font-offset)); font-weight:600; color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(st.name || 'Unknown')}</div>
                <div style="font-size: calc(10px + var(--font-offset)); color:var(--text-muted);">${escHtml(st.country || st.tags || '')}</div>
            </div>`;
        card.addEventListener('click', function() {
            var url = st.url || st.url_resolved || '';
            if (url) {
                import('../../bridge.js').then(function(b) {
                    b.playRadioStation(url, st.name || 'Radio');
                });
            }
        });
        row.appendChild(card);
    }
}

function formatRediscoverAge(days) {
    const value = Number(days) || 0;
    if (value >= 730) return `${Math.floor(value / 365)} years ago`;
    if (value >= 365) return 'a year ago';
    if (value >= 60) return `${Math.floor(value / 30)} months ago`;
    return `${Math.max(1, Math.round(value))} days ago`;
}

function renderRediscoverCards(row, cardW) {
    row.innerHTML = '';
    if (_rediscoverSongs.length < 5) return;
    for (const s of _rediscoverSongs) {
        const src = s.cover_art_path && s.cover_art_path !== 'not-found'
            ? localUrlVersioned(s.cover_art_path, s.cover_art_version)
            : '';
        const card = document.createElement('div');
        card.style.cssText = `flex:0 0 ${cardW}px; border-radius:8px; overflow:hidden; background:var(--bg-panel); cursor:pointer; content-visibility:auto; contain-intrinsic-size:0 ${cardW}px;`;
        card.title = `Play ${s.artist || 'Unknown'} - ${s.title || 'Untitled'}`;
        card.innerHTML = `
            <div style="position:relative; width:${cardW}px; height:${cardW}px;">
                ${src
                    ? `<img src="${src}" loading="lazy" decoding="async" style="width:100%; height:100%; object-fit:cover; display:block;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">`
                    : ''}
                <div style="display:${src ? 'none' : 'flex'}; width:100%; height:100%; align-items:center; justify-content:center; background:var(--bg-panel);"><i class="album-icon"></i></div>
                <div style="position:absolute; inset:0; display:flex; align-items:center; justify-content:center; background:rgba(0,0,0,0); transition:background 0.15s;" class="rd-card-overlay">
                    <button title="Play Now" style="width:48px; height:48px; border-radius:50%; border:none; background:var(--accent); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size:calc(22px + var(--font-offset)); opacity:0; transition:opacity 0.15s;"><i class="fas fa-play" style="margin-left:2px;"></i></button>
                </div>
            </div>
            <div style="padding:8px 10px;">
                <div style="font-size: calc(12px + var(--font-offset)); font-weight:600; color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(s.title || 'Untitled')}</div>
                <div style="font-size: calc(11px + var(--font-offset)); color:var(--accent); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer;" class="track-link" data-artist="${escHtml(s.artist || '')}">${escHtml(s.artist || 'Unknown')}</div>
                <div style="font-size: calc(10px + var(--font-offset)); color:var(--text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">Last played ${escHtml(formatRediscoverAge(s.days_since_played))}</div>
            </div>`;

        const overlay = card.querySelector('.rd-card-overlay');
        const playButton = overlay.querySelector('button');
        card.addEventListener('mouseenter', () => { overlay.style.background = 'rgba(0,0,0,0.5)'; playButton.style.opacity = '1'; });
        card.addEventListener('mouseleave', () => { overlay.style.background = 'rgba(0,0,0,0)'; playButton.style.opacity = '0'; });

        const play = (e) => {
            if (e) {
                if (e.target && e.target.closest && e.target.closest('.track-link')) return;
                e.stopPropagation();
            }
            if (!s.file_path) return;
            playNow([s]);
            _rediscoverSongs = _rediscoverSongs.filter(item => item.id !== s.id);
            renderRediscoverCards(row, cardW);
            updateRediscoverVisibility(document.getElementById('section-home'));
        };
        card.addEventListener('click', play);
        playButton.addEventListener('click', play);

        card.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            if (!s.file_path) return;
            showContextMenu(buildContextMenuItems(s), e.clientX, e.clientY);
        });

        card.__ariaSong = s;
        card.draggable = true;
        card.addEventListener('dragstart', (e) => {
            e.dataTransfer.effectAllowed = 'copy';
            const json = JSON.stringify({
                id: s.id || 0,
                file_path: s.file_path,
                title: s.title || '',
                artist: s.artist || '',
                album: s.album || '',
                cover_art_path: s.cover_art_path || '',
            });
            e.dataTransfer.setData('application/aria-song', json);
            e.dataTransfer.setData('text/plain', json); window.__lastDragData = json;
        });

        row.appendChild(card);
    }
}

async function loadMoodGenres() {
    try {
        const result = bridge.getGenreMoodsDetailed();
        const json = (result && typeof result.then === 'function') ? await result : result;
        _moodGenres = JSON.parse(json || '[]');
    } catch (_) { _moodGenres = []; }
}

function hashString(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash = hash & hash;
    }
    return Math.abs(hash);
}

function genreColor(genre) {
    const h = hashString(genre) % 360;
    const s = 55 + (hashString(genre + 's') % 25);
    const l = 35 + (hashString(genre + 'l') % 30);
    return `hsl(${h}, ${s}%, ${l}%)`;
}

function renderMoodCards(moodRow, cardW) {
    moodRow.innerHTML = '';
    if (!_moodGenres.length) {
        moodRow.innerHTML = `<div style="padding:24px; font-size: calc(14px + var(--font-offset)); color:var(--text-muted); text-align:center; width:100%;">Play some songs with genres to see moods.</div>`;
        return;
    }

    for (const mood of _moodGenres) {
        const bg = genreColor(mood.genre);
        const card = document.createElement('div');
        card.style.cssText = `flex: 0 0 ${cardW}px; border-radius:8px; overflow:hidden; background:var(--bg-panel); content-visibility:auto; contain-intrinsic-size:0 ${cardW}px;`;
        card.title = mood.genre;

        const mainGenreLabel = escHtml(mood.genre);
        const combinedGenres = mood.combinedGenres || [];
        const similarGenres = mood.similarGenres || [];

        // Show combined genres if available, otherwise similar genres
        const displayGenres = combinedGenres.length > 0 ? combinedGenres : similarGenres;

        // Build genres HTML with direct onclick handlers
        const genresHtml = displayGenres.slice(0, 4).map(g => {
            const escaped = escHtml(g);
            return `<span class="genre-link" style="cursor:pointer;" onclick="event.stopPropagation(); navigateToTracks('${escaped}')">${escaped}</span>`;
        }).join(', ');

        card.innerHTML = `
            <div class="mood-card-inner" style="position:relative; width:${cardW}px; height:${cardW}px; background:${bg};">
                <div class="mood-dj-btn" style="display:none; position:absolute; inset:0; background:rgba(0,0,0,0.4); flex-direction:column; align-items:center; justify-content:center; z-index:2;">
                    <button style="width:56px; height:56px; border-radius:50%; border:none; background:var(--accent); color:var(--text-main); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size:24px; box-shadow:0 2px 12px rgba(0,0,0,0.4);"><i class="fas fa-wand-magic-sparkles"></i></button>
                </div>
                <div style="position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:12px; text-align:center;">
                    <div style="font-size: calc(14px + var(--font-offset)); font-weight:700; color:var(--text-main); text-shadow:var(--text-shadow); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:100%;">${mainGenreLabel}</div>
                </div>
            </div>
            <div style="padding:8px 10px;">
                <div class="genre-link" style="font-size: calc(12px + var(--font-offset)); font-weight:600; color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer;" onclick="navigateToTracks('${escHtml(mood.genre)}')">${mainGenreLabel}</div>
                ${genresHtml ? `<div style="font-size: calc(10px + var(--font-offset)); color:var(--accent); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${genresHtml}</div>` : ''}
            </div>`;

        const inner = card.querySelector('.mood-card-inner');
        const djBtn = inner.querySelector('.mood-dj-btn');
        card.addEventListener('mouseenter', () => { djBtn.style.display = 'flex'; });
        card.addEventListener('mouseleave', () => { djBtn.style.display = 'none'; });

        djBtn.querySelector('button').addEventListener('click', async (e) => {
            e.stopPropagation();
            const songsResult = bridge.getGenreSongs(mood.genre);
            const songsJson = (songsResult && typeof songsResult.then === 'function') ? await songsResult : songsResult;
            const songs = JSON.parse(songsJson || '[]');
            if (songs.length > 0) {
                startSmartDjAction(songs, 'clicked', mood.genre);
            }
        });

        moodRow.appendChild(card);
    }
}

// Make navigateToTracks available globally for inline onclick handlers
window.navigateToTracks = (genre) => {
    window.location.hash = '/tracks';
    setTimeout(() => {
        const searchInput = document.getElementById('library-search');
        if (searchInput) {
            searchInput.value = genre;
            searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
    }, 100);
};

export function refreshMostPlayedCards() {
    const mpRow = document.getElementById('most_played-row');
    if (!mpRow || !_mostPlayed.length) return;
    const cardW = getCardW();

    const cards = mpRow.children;
    if (cards.length === _mostPlayed.length) {
        for (const card of cards) {
            card.style.flex = `0 0 ${cardW}px`;
            card.style.containIntrinsicSize = `0 ${cardW}px`;
            const cover = card.firstElementChild;
            if (cover) { cover.style.width = cardW + 'px'; cover.style.height = cardW + 'px'; }
        }
    } else {
        renderMostPlayedCards(mpRow, cardW);
    }
}

export function refreshRecentlyPlayedCards() {
    const rpRow = document.getElementById('recently_played-row');
    if (!rpRow) return;
    const cardW = getCardW();
    renderRecentlyPlayedCards(rpRow, cardW);
    const rpStep = cardW + CARD_GAP;
    rpRow.style.transform = `translateX(-${_rpOffset * rpStep}px)`;
}

export function refreshExploreCards() {
    const exRow = document.getElementById('explore-row');
    if (!exRow) return;
    const cardW = getCardW();
    renderExploreCards(exRow, cardW);
    const exStep = cardW + CARD_GAP;
    exRow.style.transform = `translateX(-${_exOffset * exStep}px)`;
}

export function refreshFavoriteSongsCards() {
    const fsRow = document.getElementById('favorite_songs-row');
    if (!fsRow) return;
    const cardW = getCardW();
    renderFavoriteSongsCards(fsRow, cardW);
}

export function refreshFavoriteStationsCards() {
    const stRow = document.getElementById('favorite_stations-row');
    if (!stRow) return;
    const cardW = getCardW();
    renderFavoriteStationsCards(stRow, cardW);
}

export function refreshMoodCards() {
    const moodRow = document.getElementById('moods-row');
    if (!moodRow) return;
    const cardW = getCardW();
    renderMoodCards(moodRow, cardW);
}

export function refreshBannerSize() {
    const bannerCover = document.querySelector('#home-cover')?.parentElement;
    if (!bannerCover) return;
    const s = getBannerSize();
    bannerCover.style.width = s + 'px';
    bannerCover.style.height = s + 'px';
}

// Banner click and context menu - set up once
let _wired = false;
function wireBanner(host) {
    if (_wired) return;
    _wired = true;
    const banner = host.querySelector('#home-banner');
    if (!banner) return;
    banner.addEventListener('click', () => {
        const song = _songs[_index];
        if (!song || !song.file_path) return;
        playNow([song]);
    });
    banner.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const song = _songs[_index];
        if (!song || !song.file_path) return;
        showContextMenu(buildContextMenuItems(song), e.clientX, e.clientY);
    });

    banner.addEventListener('mouseenter', () => {
        _paused = true;
    });
    banner.addEventListener('mouseleave', () => {
        _paused = false;
    });

    // Delegate artist/album link clicks on the banner
    banner.addEventListener('click', (e) => {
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

function renderBanner(host) {
    const s = _songs[_index];
    if (!s) return;
    const banner = host.querySelector('#home-banner');
    const bg = host.querySelector('#home-bg');
    const cover = host.querySelector('#home-cover');
    const placeholder = host.querySelector('#home-cover-placeholder');
    const title = host.querySelector('#home-title');
    const artist = host.querySelector('#home-artist');
    const album = host.querySelector('#home-album');
    const dur = host.querySelector('#home-duration');
    if (!banner || !cover || !title) return;

    if (s.cover_art_path && s.cover_art_path !== 'not-found') {
        const src = localUrlVersioned(s.cover_art_path, s.cover_art_version);
        if (cover) { cover.src = src; cover.style.display = ''; }
        if (placeholder) placeholder.style.display = 'none';
        if (bg) {
            bg.style.backgroundImage = 'none';
            requestAnimationFrame(() => {
                if (bg) { bg.style.backgroundImage = `url("${src}")`; bg.style.display = ''; }
            });
        }
    } else {
        if (cover) cover.style.display = 'none';
        if (placeholder) placeholder.style.display = '';
        if (bg) { bg.style.backgroundImage = 'none'; bg.style.display = 'none'; }
    }

    title.textContent = s.title || '(untitled)';
    if (artist) {
        artist.textContent = s.artist || 'Unknown Artist';
        artist.dataset.artist = s.artist || '';
    }
    if (album) {
        album.textContent = s.album || '';
        album.dataset.album = s.album || '';
        album.dataset.artist = s.artist || '';
    }
    if (dur) dur.textContent = s.duration_ms ? formatDuration(s.duration_ms) : '';
}

function startScroll(host) {
    if (!_songs.length) return;
    if (_timer) return;
    _timer = setInterval(() => {
        if (_paused) return;
        if (host.style.display === 'none') return;
        _index = (_index + 1) % _songs.length;
        renderBanner(host);
    }, 5000);
}

function stopScroll() {
    if (_timer) { clearInterval(_timer); _timer = null; }
}

function formatDuration(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
}

function escHtml(s) {
    const div = document.createElement('div');
    div.textContent = s;
    return div.innerHTML;
}

const DEFAULT_HOME_SECTIONS = ['banner', 'recently_played', 'most_played', 'rediscover', 'explore', 'moods'];
const ALL_HOME_SECTIONS = ['banner', 'recently_played', 'most_played', 'rediscover', 'explore', 'moods', 'favorite_songs', 'favorite_stations'];

const SECTION_LABELS = {
    banner: 'Featured',
    favorite_songs: 'Favorite Songs',
    recently_played: 'Recently Played',
    most_played: 'Most Played',
    rediscover: 'Rediscover',
    explore: 'Explore',
    moods: 'Moods',
    favorite_stations: 'Favorite Stations',
};

function buildSectionHTML(id) {
    const label = SECTION_LABELS[id] || id;
    if (id === 'banner') {
        return `
        <div data-section-id="banner" style="margin-top:32px;">
        <div id="home-banner" style="position:relative; display:flex; gap:24px; align-items:center; border-radius:12px; padding:28px; cursor:pointer; overflow:hidden; background:var(--bg-panel);">
            <div id="home-bg" style="display:none; position:absolute; inset:0; background-size:cover; background-position:center; filter:blur(40px); transform:scale(1.15); opacity:0.35; pointer-events:none;"></div>
            <div style="position:relative; z-index:1; width:${getBannerSize()}px; height:${getBannerSize()}px; border-radius:8px; overflow:hidden; flex-shrink:0; background:var(--bg-dark); display:flex; align-items:center; justify-content:center; box-shadow:0 4px 20px rgba(0,0,0,0.4);">
                <i class="album-icon" id="home-cover-placeholder"></i>
                <img id="home-cover" src="" style="display:none; width:100%; height:100%; object-fit:cover;">
            </div>
            <div style="position:relative; z-index:1; display:flex; flex-direction:column; gap:6px; min-width:0;">
                <div id="home-title" style="font-size: calc(22px + var(--font-offset)); font-weight:600; color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; text-shadow:var(--text-shadow);"></div>
                <div id="home-artist" style="font-size: calc(17px + var(--font-offset)); color:var(--accent); text-shadow:var(--text-shadow); cursor:pointer;" class="track-link"></div>
                <div id="home-album" style="font-size: calc(15px + var(--font-offset)); color:var(--accent); text-shadow:var(--text-shadow); cursor:pointer;" class="track-link"></div>
                <div id="home-duration" style="font-size: calc(14px + var(--font-offset)); color:var(--accent); margin-top:4px; text-shadow:var(--text-shadow);"></div>
            </div>
            <button id="home-prev" style="position:absolute; left:8px; top:50%; transform:translateY(-50%); z-index:2; width:36px; height:36px; border-radius:50%; background:rgba(0,0,0,0.5); border:none; color:var(--text-main); font-size: calc(14px + var(--font-offset)); cursor:pointer; display:flex; align-items:center; justify-content:center; backdrop-filter:blur(4px); opacity:0; transition:opacity 0.2s;"
                    onmouseenter="this.style.opacity='1'" onmouseleave="this.style.opacity='0'">
                <i class="fas fa-chevron-left"></i>
            </button>
            <button id="home-next" style="position:absolute; right:8px; top:50%; transform:translateY(-50%); z-index:2; width:36px; height:36px; border-radius:50%; background:rgba(0,0,0,0.5); border:none; color:var(--text-main); font-size: calc(14px + var(--font-offset)); cursor:pointer; display:flex; align-items:center; justify-content:center; backdrop-filter:blur(4px); opacity:0; transition:opacity 0.2s;"
                    onmouseenter="this.style.opacity='1'" onmouseleave="this.style.opacity='0'">
                <i class="fas fa-chevron-right"></i>
            </button>
        </div>
        </div>`;
    }
    return `
        <div data-section-id="${id}" style="margin-top:32px;">
            <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px;">
                <h3 style="margin:0; font-size: calc(18px + var(--font-offset)); font-weight:600; color:var(--text-main);">${label}</h3>
                <div style="display:flex; align-items:center; gap:8px;">
                    <button id="${id}-prev" style="width:28px; height:28px; border-radius:50%; background:var(--bg-panel); border:1px solid var(--border); color:var(--text-muted); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(10px + var(--font-offset));"><i class="fas fa-chevron-left"></i></button>
                    <button id="${id}-next" style="width:28px; height:28px; border-radius:50%; background:var(--bg-panel); border:1px solid var(--border); color:var(--text-muted); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size: calc(10px + var(--font-offset));"><i class="fas fa-chevron-right"></i></button>
                </div>
            </div>
            <div style="overflow:hidden;">
            <div id="${id}-row" style="display:flex; gap:12px; transition:transform 0.3s ease;"></div>
            </div>
        </div>`;
}

function buildTemplate() {
    var sections = config.get('home_sections', DEFAULT_HOME_SECTIONS);
    var vis = {};
    sections.forEach(function(id) { vis[id] = true; });
    var ordered = config.get('home_sections_all', null);
    if (!ordered) {
        ordered = ALL_HOME_SECTIONS.slice();
    } else {
        var missing = [];
        ALL_HOME_SECTIONS.forEach(function(id) {
            if (ordered.indexOf(id) === -1) missing.push(id);
        });
        ordered = ordered.concat(missing);
    }
    var inner = ordered.map(function(id) {
        return buildSectionHTML(id);
    }).join('\n');
    var wrapper = document.createElement('div');
    wrapper.style.cssText = 'display:flex; flex-direction:column; height:100%; overflow-y:auto;';
    wrapper.innerHTML = inner;
    ordered.forEach(function(id) {
        if (!vis[id]) {
            var el = wrapper.querySelector('[data-section-id="' + id + '"]');
            if (el) el.style.display = 'none';
        }
    });
    return wrapper.outerHTML;
}
