/* Static demo bridge for the Aria frontend.
 *
 * The real app talks to Python through window.bridge (QWebChannel). On the
 * static site there is no Python, so this script supplies a small in-memory
 * library and fakes just enough of the API to browse the UI. The demo player
 * uses a real HTML audio element loaded with public-domain recordings.
 *
 * It is injected at the end of the built demo/index.html, after the Qt/QWebChannel
 * block, and only activates when window.qt is absent.
 */
(function () {
    if (typeof window === 'undefined') return;
    if (window.qt && window.qt.webChannelTransport) return;
    if (window.__ARIA_DEMO_ACTIVE__) return;
    window.__ARIA_DEMO_ACTIVE__ = true;

    // Asset URLs are built as /local/...; make that relative to the demo dir.
    // Prefer the script URL so /demo (without a trailing slash) also works.
    var demoScript = document.currentScript;
    var demoBase = demoScript
        ? new URL('.', demoScript.src).pathname
        : new URL('.', location.href).pathname;
    window.__ARIA_LOCAL_BASE__ = demoBase.replace(/\/$/, '');

    var DATA = window.__ARIA_DEMO_DATA__;
    if (!DATA) {
        console.warn('[aria-demo] demo-data.js did not load');
        return;
    }
    var ARTIST_IMAGES = DATA.artistImages;
    var ARTIST_BIOS = DATA.artistBios;
    var songs = DATA.songs;
    var albums = DATA.albums;
    var artists = DATA.artists;
    var PLAYLISTS = DATA.playlists;
    var MOODS = DATA.moods;
    var HOME_STATS = DATA.homeStats;
    var AUDIOBOOK = DATA.audiobook;
    var RADIO_STATIONS = DATA.radioStations || [];
    var RADIO_FAVORITES = RADIO_STATIONS.slice(0, 2);
    // Truthy demo marker used by the visualizer for synthetic fallbacks.
    window.__ARIA_DEMO_AUDIO__ = 'demo';

    function localUrl(filePath) {
        if (!filePath) return '';
        var base = window.__ARIA_LOCAL_BASE__ || '';
        var prefix = filePath.charAt(0) === '/' ? '/local' : '/local/';
        return base + prefix + encodeURI(filePath).replace(/#/g, '%23');
    }

    function findSongByPath(path) {
        for (var i = 0; i < songs.length; i++) {
            if (songs[i].file_path === path) return songs[i];
        }
        return null;
    }
    function findSongById(id) {
        for (var i = 0; i < songs.length; i++) {
            if (songs[i].id === Number(id)) return songs[i];
        }
        return null;
    }
    function playlistPublic(p) {
        return {
            id: p.id, name: p.name, color: p.color,
            cover_art_path: p.cover_art_path || '', sort_order: p.sort_order,
            song_count: p._songs.length
        };
    }
    function makeSignal() {
        var subs = [];
        return {
            connect: function (cb) {
                if (typeof cb === 'function' && subs.indexOf(cb) < 0) subs.push(cb);
            },
            disconnect: function (cb) {
                var i = subs.indexOf(cb);
                if (i >= 0) subs.splice(i, 1);
            },
            _emit: function () {
                var args = arguments;
                subs.slice().forEach(function (fn) {
                    try { fn.apply(null, args); } catch (e) { /* ignore */ }
                });
            }
        };
    }

    var playerSignal = makeSignal();
    var errorSignal = makeSignal();
    var progressSignal = makeSignal();
    var debugSignal = makeSignal();

    var state = {
        track: null,
        playing: false,
        positionMs: 0,
        durationMs: 0,
        volume: 0.8,
        speed: 1
    };

    function emitPlayer(name, payload) {
        playerSignal._emit(name, payload || {});
    }
    function setPlayerState(value) {
        emitPlayer('state_changed', { state: value });
    }
    function emitTrackLoaded(song, durationMs) {
        emitPlayer('track_loaded', {
            id: song.id,
            path: song.file_path,
            title: song.title,
            artist: song.artist,
            album: song.album,
            cover_art_path: song.cover_art_path,
            duration_ms: durationMs || song.duration_ms,
            resume_ms: 0
        });
    }

    // Audible demo player. The visualizer uses a separate silenced element for
    // its FFT so this one is what the listener actually hears.
    var playerAudio = new Audio();
    playerAudio.preload = 'auto';
    playerAudio.crossOrigin = 'anonymous';
    window.__ariaDemoAudioEl = playerAudio;
    var _switching = false;

    function currentPositionMs() {
        return Math.max(0, Math.round((playerAudio.currentTime || 0) * 1000));
    }
    function currentDurationMs() {
        var d = playerAudio.duration;
        return Number.isFinite(d) && d > 0 ? Math.round(d * 1000) : (state.track ? state.track.duration_ms : 0);
    }

    playerAudio.addEventListener('timeupdate', function () {
        state.positionMs = currentPositionMs();
        emitPlayer('position_changed', { position_ms: state.positionMs });
    });
    playerAudio.addEventListener('play', function () {
        state.playing = true;
        setPlayerState('playing');
    });
    playerAudio.addEventListener('pause', function () {
        if (_switching || playerAudio.ended) return;
        state.playing = false;
        setPlayerState('paused');
    });
    playerAudio.addEventListener('ended', function () {
        state.playing = false;
        setPlayerState('ended');
    });
    playerAudio.addEventListener('loadedmetadata', function () {
        state.durationMs = currentDurationMs();
        if (state.track) emitTrackLoaded(state.track, state.durationMs);
    });
    playerAudio.addEventListener('error', function () {
        console.warn('[aria-demo] audio error:', playerAudio.src);
    });

    function loadAudio(path, autoPlay) {
        var song = findSongByPath(path) || state.track;
        state.track = song;
        state.positionMs = 0;
        state.playing = false;
        _switching = true;
        playerAudio.pause();
        setTimeout(function () { _switching = false; }, 0);
        if (!song) {
            playerAudio.removeAttribute('src');
            setPlayerState('stopped');
            return;
        }
        state.durationMs = song.duration_ms;
        playerAudio.src = localUrl(song.file_path);
        playerAudio.volume = state.volume;
        playerAudio.playbackRate = state.speed;
        emitTrackLoaded(song, song.duration_ms);
        playerAudio.load();
        if (autoPlay) {
            var played = playerAudio.play();
            if (played && played.catch) played.catch(function () { setPlayerState('paused'); });
        } else {
            setPlayerState('paused');
        }
    }

    var impl = {
        // Signals
        player_event: playerSignal,
        error: errorSignal,
        progress: progressSignal,
        debug_log: debugSignal,

        // App / config
        load_config: function () {
            return JSON.stringify({
                aria_theme: 'aria',
                volume: 0.8,
                crossfade_seconds: 0,
                first_run: false,
                onboarding_complete: true,
                app_font: 'techna',
                lyrics_panel_location: 'right',
                auto_overlay_in_viz: false
            });
        },
        save_config: function () {},
        load_themes: function () { return '[]'; },
        save_themes: function () {},
        get_app_version: function () { return '1.3.0 demo'; },
        get_cpu_count: function () { return 8; },
        get_http_port: function () {
            if (location.port) return Number(location.port);
            return location.protocol === 'https:' ? 443 : 80;
        },
        get_system_fonts: function () { return '[]'; },
        get_license: function () {
            return 'Aria is free software under the GNU Affero General Public License v3.\n\n' +
                'This is a static demo with public-domain classical recordings.';
        },
        is_page_loaded: function () { return true; },
        get_last_source: function () { return ''; },
        get_logs: function () { return '[]'; },
        get_models_status: function () { return '{}'; },
        get_file_association_status: function () { return '{}'; },
        get_backup_info: function () { return '{}'; },

        // Library
        get_library: function () { return JSON.stringify(songs); },
        get_song: function (id) { return JSON.stringify(findSongById(id) || {}); },
        get_song_count: function () { return songs.length; },
        search_songs: function (query) {
            var q = String(query || '').toLowerCase();
            if (!q) return JSON.stringify(songs);
            return JSON.stringify(songs.filter(function (s) {
                return (s.title + ' ' + s.artist + ' ' + s.album).toLowerCase().indexOf(q) >= 0;
            }));
        },
        get_favorite_songs: function () {
            return JSON.stringify(songs.filter(function (s) { return s.favorite; }));
        },
        get_random_songs: function () { return JSON.stringify(songs); },
        get_most_played: function () {
            return JSON.stringify(songs.slice().sort(function (a, b) { return b.play_count - a.play_count; }));
        },
        get_recently_played: function () {
            return JSON.stringify(songs.filter(function (s) { return s.last_played; }));
        },
        get_home_banner: function () {
            return JSON.stringify(songs.filter(function (s) { return s.cover_art_path; }));
        },
        get_home_stats: function () { return JSON.stringify(HOME_STATS); },
        get_genre_moods_detailed: function () { return JSON.stringify(MOODS); },
        get_genre_moods: function () {
            return JSON.stringify([{ genre: 'Synthwave', weight: 4 }]);
        },
        get_genre_songs: function (genre) {
            var g = String(genre || '').toLowerCase();
            return JSON.stringify(songs.filter(function (s) {
                return s.genre.toLowerCase().indexOf(g) >= 0;
            }));
        },
        get_smart_dj: function () { return JSON.stringify(songs.slice(0, 8)); },
        get_smart_dj_by_genre: function () { return JSON.stringify(songs.slice(0, 8)); },

        // Artists / albums
        get_artists: function () { return JSON.stringify(artists); },
        get_artists_with_missing_metadata: function () { return '[]'; },
        get_artist_bio: function (name) {
            return JSON.stringify({ annotation: ARTIST_BIOS[name] || '', source: 'Demo' });
        },
        get_artist_image: function (name) {
            return JSON.stringify({ image_path: ARTIST_IMAGES[name] || '' });
        },
        get_top_songs_by_artist: function (name, limit) {
            var list = songs.filter(function (s) { return s.artist === name; })
                .sort(function (a, b) { return b.play_count - a.play_count; });
            return JSON.stringify(list.slice(0, Number(limit) || 5));
        },
        get_all_albums: function () { return JSON.stringify(albums); },
        get_albums_by_artist: function (name) {
            return JSON.stringify(albums.filter(function (a) { return a.artist === name; }));
        },
        get_albums_by_artist_with_missing_metadata: function () { return '[]'; },
        get_songs_by_album: function (album) {
            return JSON.stringify(songs.filter(function (s) { return s.album === album; }));
        },
        get_album_metadata: function () { return '{}'; },
        get_album_art_setting: function () { return 'embedded'; },
        get_album_art_custom_path: function () { return ''; },
        get_album_song_count: function (album) {
            return songs.filter(function (s) { return s.album === album; }).length;
        },
        get_album_artist_count: function (album) {
            var seen = {};
            songs.forEach(function (s) { if (s.album === album) seen[s.artist] = 1; });
            return Object.keys(seen).length;
        },

        // Playlists
        get_playlists: function () { return JSON.stringify(PLAYLISTS.map(playlistPublic)); },
        get_playlist_songs: function (id) {
            var p = PLAYLISTS.filter(function (x) { return x.id === Number(id); })[0];
            if (!p) return '[]';
            return JSON.stringify(p._songs.map(findSongById).filter(Boolean));
        },
        create_playlist: function () { return 0; },
        rename_playlist: function () {},
        delete_playlist: function () {},
        set_playlist_color: function () {},
        reorder_playlists: function () { return true; },
        add_song_to_playlist: function () { return false; },
        remove_song_from_playlist: function () {},
        reorder_playlist: function () { return true; },

        get_audio_path: function () { return state.track ? state.track.file_path : ''; },

        // Playback (real audio)
        load_audio: function (path, autoPlay) { loadAudio(path, autoPlay); },
        load_audio_chapter: function (path, autoPlay) { loadAudio(path, autoPlay); },
        preload_standby: function () {},
        play: function () {
            var played = playerAudio.play();
            if (played && played.catch) played.catch(function () {});
        },
        pause: function () { playerAudio.pause(); },
        stop: function () {
            playerAudio.pause();
            try { playerAudio.currentTime = 0; } catch (e) {}
            state.playing = false;
            state.positionMs = 0;
            emitPlayer('position_changed', { position_ms: 0 });
            setPlayerState('stopped');
        },
        seek: function (ms) {
            var target = Math.max(0, Number(ms) || 0);
            try { playerAudio.currentTime = target / 1000; } catch (e) {}
            state.positionMs = target;
            emitPlayer('position_changed', { position_ms: target });
        },
        set_volume: function (v) {
            // The UI sends a square-root-tapered volume; undo it for playback.
            var tapered = Math.max(0, Math.min(1, Number(v) || 0));
            state.volume = tapered * tapered;
            playerAudio.volume = state.volume;
        },
        set_speed: function (s) {
            state.speed = Math.max(0.1, Math.min(4, Number(s) || 1));
            playerAudio.playbackRate = state.speed;
            if (window.__ariaVizAudioEl) {
                try { window.__ariaVizAudioEl.playbackRate = state.speed; } catch (e) {}
            }
            emitPlayer('rate_changed', { rate: state.speed });
        },
        set_repeat_mode: function (json) {
            var mode = 'off';
            try { mode = JSON.parse(json || '{}').mode || 'off'; } catch (e) {}
            emitPlayer('repeat_mode_changed', { mode: mode });
        },
        get_position: function () { return currentPositionMs(); },
        get_duration: function () { return currentDurationMs(); },
        is_paused: function () { return playerAudio.paused; },
        record_song_play: function () {},
        notify_shuffle: function () {},
    };

    // Anything not implemented above gets a harmless default. Methods that
    // look like callbacks are invoked with an empty result so UI code never
    // hangs waiting for Python.
    // Expose the object so demo-media.js can add audiobook/radio helpers.
    window.__ariaDemoImpl = impl;
    window.__ariaDemoContext = {
        emitPlayer: emitPlayer,
        localUrl: localUrl,
        audiobook: AUDIOBOOK,
        radioStations: RADIO_STATIONS,
        radioFavorites: RADIO_FAVORITES
    };

    var bridge = new Proxy(impl, {
        get: function (target, prop) {
            if (prop in target) return target[prop];
            if (typeof prop === 'symbol') return undefined;
            var name = String(prop);
            var fn = function () {
                var args = Array.prototype.slice.call(arguments);
                var cb = args.length && typeof args[args.length - 1] === 'function'
                    ? args[args.length - 1] : null;
                var value;
                if (/^(is_|has_|can_)/.test(name)) value = false;
                else if (/_count$/.test(name) || /^count_/.test(name)) value = 0;
                else value = '';
                if (cb) setTimeout(function () { try { cb(value); } catch (e) {} }, 0);
                return value;
            };
            fn.connect = function () {};
            fn.disconnect = function () {};
            return fn;
        }
    });

    window.bridge = bridge;
    // Keep bridgeReady false until DOMContentLoaded so app.js attaches its
    // bridge-ready listener instead of running before other modules are ready.
    window.bridgeReady = false;

    function boot() {
        window.bridgeReady = true;
        try {
            if (typeof window.applyThemeImmediate === 'function') {
                window.applyThemeImmediate('aria');
            }
        } catch (e) {}
        document.dispatchEvent(new Event('bridge-ready'));
        hideDemoSplashIfNeeded();
        refreshDemoLibraryViews();
    }

    function refreshDemoLibraryViews() {
        var hash = location.hash || '';
        if (hash !== '#/tracks' && hash !== '#/favorites' && hash !== '#/playlists') return;
        setTimeout(function () {
            document.dispatchEvent(new Event('library-songs-changed'));
        }, 250);
    }

    function hideDemoSplashIfNeeded() {
        var hash = location.hash || '';
        if (hash === '' || hash === '#/' || hash === '#/home') return;
        var tries = 0;
        function attempt() {
            var el = document.getElementById('loading-screen');
            if (!el) return;
            if (window._ariaThemeApplied || ++tries > 40) {
                el.classList.add('fade-out');
                setTimeout(function () { if (el.parentNode) el.remove(); }, 500);
                return;
            }
            setTimeout(attempt, 50);
        }
        setTimeout(attempt, 150);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        setTimeout(boot, 0);
    }
})();
