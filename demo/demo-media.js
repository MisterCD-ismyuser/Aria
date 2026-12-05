/* Audiobooks, radio, and misc demo bridge methods. Loaded after
 * demo-bridge.js and merged into the mock bridge object. */
(function () {
    var ctx = window.__ariaDemoContext;
    var impl = window.__ariaDemoImpl;
    if (!ctx || !impl) return;
    var AUDIOBOOK = ctx.audiobook;
    var RADIO_STATIONS = ctx.radioStations;
    var RADIO_FAVORITES = ctx.radioFavorites;
    var emitPlayer = ctx.emitPlayer;
    var localUrl = ctx.localUrl;

    // Audiobook player (separate from the music player).
    var bookAudio = new Audio();
    bookAudio.preload = 'auto';
    bookAudio.crossOrigin = 'anonymous';
    window.__ariaBookAudio = bookAudio;
    var bookVolume = 0.8;
    var bookSpeed = 1;
    var bookPendingSeekMs = 0;
    var bookSwitching = false;
    function bookPositionMs() {
        return Math.max(0, Math.round((bookAudio.currentTime || 0) * 1000));
    }
    bookAudio.addEventListener('timeupdate', function () {
        emitPlayer('ab_position_changed', { position_ms: bookPositionMs() });
    });
    bookAudio.addEventListener('play', function () {
        emitPlayer('ab_state_changed', { state: 'playing' });
    });
    bookAudio.addEventListener('pause', function () {
        if (bookSwitching || bookAudio.ended) return;
        emitPlayer('ab_state_changed', { state: 'paused' });
    });
    bookAudio.addEventListener('ended', function () {
        emitPlayer('ab_state_changed', { state: 'ended' });
    });
    bookAudio.addEventListener('loadedmetadata', function () {
        if (bookPendingSeekMs > 0) {
            try { bookAudio.currentTime = bookPendingSeekMs / 1000; } catch (e) {}
            bookPendingSeekMs = 0;
        }
    });

    Object.assign(impl, {
        // Audiobooks
        get_audiobooks: function () { return JSON.stringify([AUDIOBOOK]); },
        get_audiobook: function () { return JSON.stringify(AUDIOBOOK); },
        get_audiobook_folders: function () { return JSON.stringify(['/books']); },
        get_audiobook_root: function () { return '/books'; },
        get_audiobook_reader_state: function () {
            return JSON.stringify({
                files: [{ path: '/books/the-art-of-war.html', name: 'The Art of War.html' }],
                files_detected: true,
                current_path: '/books/the-art-of-war.html',
                positions: {}
            });
        },
        save_audiobook_reader_state: function () {},
        list_book_files: function () {
            return JSON.stringify([{ path: '/books/the-art-of-war.html', name: 'The Art of War.html' }]);
        },
        get_book_for_audiobook: function () { return '/books/the-art-of-war.html'; },
        get_book_epub_path: function () { return '/books/the-art-of-war.html'; },
        get_book_html_path: function () { return '/books/the-art-of-war.html'; },
        is_book_cache_valid: function () { return true; },
        start_book_conversion_priority: function () {},
        invalidate_book_cache: function () {},
        get_book_info: function () { return '{}'; },
        get_book_text: function () { return ''; },
        get_book_page_cache: function () { return 'null'; },
        save_book_page_cache: function () {},
        get_bookmarks: function () { return '[]'; },
        save_bookmark: function () { return 0; },
        delete_bookmark: function () {},
        update_bookmark_notes: function () {},
        get_audiobook_speed: function () { return bookSpeed; },
        get_audiobook_volume: function () { return bookVolume; },
        start_audiobook_mode: function () {
            var music = window.__ariaDemoAudioEl;
            if (music) music.pause();
        },
        stop_audiobook_mode: function () {
            bookAudio.pause();
            emitPlayer('ab_state_changed', { state: 'stopped' });
        },
        audiobook_load: function (path, startMs) {
            if (!path) return;
            var music = window.__ariaDemoAudioEl;
            if (music) music.pause();
            bookSwitching = true;
            try { bookAudio.pause(); } catch (e) {}
            setTimeout(function () { bookSwitching = false; }, 0);
            bookPendingSeekMs = Number(startMs) || 0;
            bookAudio.src = localUrl(path);
            bookAudio.volume = bookVolume;
            bookAudio.playbackRate = bookSpeed;
            bookAudio.load();
        },
        audiobook_play: function () {
            var played = bookAudio.play();
            if (played && played.catch) played.catch(function () {});
        },
        audiobook_pause: function () { bookAudio.pause(); },
        audiobook_seek: function (ms) {
            var target = Math.max(0, Number(ms) || 0);
            try { bookAudio.currentTime = target / 1000; } catch (e) {}
            emitPlayer('ab_position_changed', { position_ms: target });
        },
        audiobook_set_speed: function (s) {
            bookSpeed = Math.max(0.5, Math.min(3, Number(s) || 1));
            bookAudio.playbackRate = bookSpeed;
            emitPlayer('ab_rate_changed', { rate: bookSpeed });
        },
        audiobook_set_volume: function (v) {
            bookVolume = Math.max(0, Math.min(1, Number(v) || 0));
            bookAudio.volume = bookVolume;
            emitPlayer('ab_volume_changed', { volume: bookVolume });
        },
        save_chapter_progress: function () {},
        scan_audiobook_folder: function () {},
        scan_all_audiobook_folders: function () {},

        // Internet radio
        get_radio_favorites: function () { return JSON.stringify(RADIO_FAVORITES); },
        save_radio_favorites: function () {},
        load_radio_stations: function (limit, offset) {
            var start = Number(offset) || 0;
            var end = limit ? start + Number(limit) : RADIO_STATIONS.length;
            return JSON.stringify(RADIO_STATIONS.slice(start, end));
        },
        search_radio_stations: function (query) {
            var q = String(query || '').toLowerCase();
            if (!q) return JSON.stringify(RADIO_STATIONS);
            return JSON.stringify(RADIO_STATIONS.filter(function (s) {
                return (s.name + ' ' + s.tags + ' ' + s.country).toLowerCase().indexOf(q) >= 0;
            }));
        },
        search_cached_radio_stations: function (query, genre, country) {
            var q = String(query || '').toLowerCase();
            var g = String(genre || '').toLowerCase();
            var c = String(country || '').toLowerCase();
            return JSON.stringify(RADIO_STATIONS.filter(function (s) {
                if (q && (s.name + ' ' + s.tags).toLowerCase().indexOf(q) < 0) return false;
                if (g && s.tags.toLowerCase().indexOf(g) < 0) return false;
                if (c && s.country.toLowerCase() !== c) return false;
                return true;
            }));
        },
        get_radio_genres: function () {
            return JSON.stringify(['synthwave', 'indie', 'electronic', 'jazz', 'downtempo']);
        },
        get_radio_countries: function () {
            return JSON.stringify([{ name: 'Demo', stationcount: RADIO_STATIONS.length }]);
        },
        needs_radio_refresh: function () { return '0'; },
        check_radio_reachable: function () { return '1'; },
        get_radio_metadata: function () { return '{}'; },
        play_radio_station: function () { emitPlayer('radio_state', { state: 'playing' }); return true; },
        pause_radio: function () { emitPlayer('radio_state', { state: 'paused' }); }, resume_radio: function () { emitPlayer('radio_state', { state: 'playing' }); }, stop_radio_station: function () { emitPlayer('radio_state', { state: 'stopped' }); },
        seek_radio: function () {}, set_radio_cover: function () {}, warm_radio_cache: function () {},
        refresh_radio_stations: function () {}, clear_radio_favicon_failures: function () {},
        cache_radio_favicon: function () { return ''; },

        get_alarms: function () { return '[]'; },
        get_custom_eq_presets: function () { return '[]'; },
        get_eq_gains: function () { return '{}'; },
        get_eq_enabled: function () { return false; },
        get_library_folders: function () { return JSON.stringify(['/demo']); },
        get_lyrics: function () { return ''; },
        get_lyrics_translation: function () { return ''; },
        list_lyrics_files: function () { return JSON.stringify(['/lyrics/demo.lrc']); },
        get_playback_position: function () { return 0; },
        get_auto_time_memory_plan: function () { return '{}'; },
        find_lyrics_for_audio: function (path, cb) {
            if (typeof cb === 'function') setTimeout(function () { cb('/lyrics/demo.lrc'); }, 0);
            return '/lyrics/demo.lrc';
        },
        play_sound: function () {},
        set_taskbar_icon: function () {},
        show_desktop_notification: function () {},
        set_editor_mode: function () {},
        reveal_in_file_manager: function () {},
        set_song_rating: function () {},
        set_song_favorite: function () {},
        set_song_exclude_smart_dj: function () {},
        set_crossfade_seconds: function () {},
        set_album_art_setting: function () {},
        set_album_art_custom_path: function () {},
        set_artist_data: function () { return '{}'; },
        pick_artist_image: function () { return ''; },
        pick_folder: function () { return ''; },
        pick_cover_local: function () { return ''; },
        pick_cover_source: function () { return ''; },
        pick_playlist_cover: function () { return ''; },
        pick_book_file: function () { return ''; },
        pick_cd_device: function () { return ''; },
        pick_wake_sound: function () { return ''; },
        search_images: function () { return '[]'; },
        search_cover_art: function () { return '[]'; },
        search_metadata: function () { return '[]'; },
        search_lrclib: function () { return '[]'; },
        save_lyrics: function () {},
        save_lyrics_translation: function () {},
        save_playlist_cover: function () {},
        clear_playlist_cover: function () {},
        update_song: function () { return '{}'; },
        update_album_metadata: function () { return '{}'; },
        download_cover_for_song: function () {},
        download_cover_to_disk: function () {},
        write_song_cover_to_file: function () {},
        write_metadata_to_files: function () {},
        write_album_cover_to_files: function () {},
        write_album_metadata_to_files: function () {},
        save_file_to_path: function () { return ''; },
        start_album_write: function () {},
        start_lookup_scan: function () {},
        start_bpm_key_scan: function () {},
        start_file_tag_scan: function () {},
        start_genre_enrichment: function () {},
        start_artist_image_scan: function () {},
        get_missing_metadata_count: function () { return 0; },
        get_absent_metadata_count: function () { return 0; },
        get_missing_by_field: function () { return '{}'; },
        get_scan_status: function () { return '{}'; },
        get_backup_details: function () { return '{}'; },
        is_fullscreen: function () { return false; },
        toggle_fullscreen: function () {},
        open_external_url: function (url) { if (url) window.open(url, '_blank', 'noopener'); },
        clipboard_write_text: function () {},
        clipboard_read_text: function () { return ''; },
        save_debug_file: function () { return ''; },
        export_diagnostics: function () { return ''; },
        quit: function () {}
    });
})();
