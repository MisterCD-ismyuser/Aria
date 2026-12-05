/* Public-domain classical demo library for the static site demo.
 * Audio excerpts come from Wikimedia Commons public-domain recordings.
 * See demo/CREDITS.md for sources.
 */
(function () {
    var ARTIST_IMAGES = {
        'Ludwig van Beethoven': '/artists/beethoven.jpg',
        'Claude Debussy': '/artists/debussy.jpg',
        'W. A. Mozart': '/artists/mozart.jpg',
        'Antonio Vivaldi': '/artists/vivaldi.jpg',
        'Frédéric Chopin': '/artists/chopin.jpg',
        'George Frideric Handel': '/artists/handel.jpg'
    };

    var ARTIST_BIOS = {
        'Ludwig van Beethoven': 'German composer and pianist (1770-1827). A bridge between the Classical and Romantic eras.',
        'Claude Debussy': 'French composer (1862-1918), a central figure of musical Impressionism.',
        'W. A. Mozart': 'Austrian composer of the Classical era (1756-1791), celebrated for his concertos, symphonies, and operas.',
        'Antonio Vivaldi': 'Italian Baroque composer and violinist (1678-1741), best known for The Four Seasons.',
        'Frédéric Chopin': 'Polish composer and pianist (1810-1849), master of Romantic piano music.',
        'George Frideric Handel': 'German-British Baroque composer (1685-1759), famous for Messiah and the Water Music.'
    };

    var ALBUM_META = [
        { album: 'Symphony No. 5', artist: 'Ludwig van Beethoven', year: 1808, genre: 'Classical', cover: '/covers/symphony5.jpg',
          tracks: [
            ['I. Allegro con brio', '/audio/beethoven-symphony5-1.ogg', 1808],
            ['II. Andante con moto', '/audio/beethoven-symphony5-2.ogg', 1808],
            ['III. Allegro', '/audio/beethoven-symphony5-3.ogg', 1808],
            ['IV. Allegro', '/audio/beethoven-symphony5-4.ogg', 1808]
          ] },
        { album: 'Violin Concerto in D major', artist: 'Ludwig van Beethoven', year: 1806, genre: 'Classical', cover: '/covers/violin-concerto.jpg',
          tracks: [
            ['II. Larghetto', '/audio/beethoven-violin-2.ogg', 1806],
            ['III. Rondo', '/audio/beethoven-violin-3.ogg', 1806]
          ] },
        { album: 'Piano Works', artist: 'Claude Debussy', year: 1905, genre: 'Classical', cover: '/covers/debussy-piano.jpg',
          tracks: [
            ['Clair de lune', '/audio/debussy-clair.ogg', 1905],
            ["Children's Corner", '/audio/debussy-children.ogg', 1908]
          ] },
        { album: 'Wind Concertos', artist: 'W. A. Mozart', year: 1774, genre: 'Classical', cover: '/covers/mozart-concertos.jpg',
          tracks: [
            ['Bassoon Concerto, I. Allegro', '/audio/mozart-bassoon.ogg', 1774],
            ['Flute Concerto, I. Allegro maestoso', '/audio/mozart-flute.ogg', 1778]
          ] },
        { album: 'The Four Seasons', artist: 'Antonio Vivaldi', year: 1725, genre: 'Baroque', cover: '/covers/four-seasons.jpg',
          tracks: [
            ['Winter, I. Allegro non molto', '/audio/vivaldi-winter.ogg', 1725]
          ] },
        { album: 'Piano Works', artist: 'Frédéric Chopin', year: 1839, genre: 'Romantic', cover: '/covers/chopin-piano.jpg',
          tracks: [
            ['Ballade No. 4 in F minor', '/audio/chopin-ballade4.ogg', 1842],
            ['Scherzo No. 3 in C-sharp minor', '/audio/chopin-scherzo3.ogg', 1839]
          ] },
        { album: 'Messiah', artist: 'George Frideric Handel', year: 1741, genre: 'Baroque', cover: '/covers/messiah.jpg',
          tracks: [
            ['Sinfony', '/audio/handel-sinfony.ogg', 1741],
            ['Pifa (Pastoral Symphony)', '/audio/handel-pifa.ogg', 1741],
            ['Hallelujah', '/audio/handel-hallelujah.ogg', 1741]
          ] }
    ];

    function pad(n) { return n < 10 ? '0' + n : String(n); }

    var songs = [];
    var nextId = 0;
    ALBUM_META.forEach(function (album) {
        album.tracks.forEach(function (t, i) {
            nextId += 1;
            var file = t[1];
            songs.push({
                id: nextId,
                title: t[0],
                artist: album.artist,
                album: album.album,
                track_num: i + 1,
                duration_ms: 75000,
                bpm: 0,
                key_signature: '',
                file_path: file,
                file_name: file.split('/').pop(),
                format: 'OGG',
                rating: 0,
                favorite: 0,
                has_word_timings: 0,
                play_count: 0,
                last_played: null,
                date_added: '2026-01-01T00:00:00',
                genre: album.genre,
                year: t[2] || album.year,
                cover_art_path: album.cover,
                cover_art_version: 1,
                skip_count: 0,
                mbid: '',
                artist_inferred: 0,
                album_inferred: 0,
                title_inferred: 0,
                other_tags: '',
                metadata_absent: 0,
                exclude_from_smart_dj: 0
            });
        });
    });

    var favoriteIds = { 1: 1, 7: 1, 10: 1, 12: 1, 16: 1 };
    songs.forEach(function (s, i) {
        if (favoriteIds[s.id]) { s.favorite = 1; s.rating = 2; }
        s.play_count = Math.max(0, 32 - i * 2);
        if (i < 8) s.last_played = new Date(Date.now() - i * 86400000).toISOString();
    });

    var albums = ALBUM_META.map(function (a) {
        var list = songs.filter(function (s) { return s.album === a.album; });
        return {
            album: a.album, year: a.year, song_count: list.length, total_song_count: list.length,
            first_song_id: list[0].id, cover_art_path: a.cover, cover_art_version: 1, artist: a.artist
        };
    });

    var artists = Object.keys(ARTIST_IMAGES).map(function (name) {
        return {
            artist: name,
            album_count: albums.filter(function (a) { return a.artist === name; }).length,
            image_path: ARTIST_IMAGES[name],
            image_version: 1
        };
    });

    var PLAYLISTS = [
        { id: 1, name: 'Classical Essentials', color: '#66b3ff', cover_art_path: '', sort_order: 0, _songs: [1, 7, 10, 11, 16] },
        { id: 2, name: 'Piano Hour', color: '#ec407a', cover_art_path: '', sort_order: 1, _songs: [7, 8, 12, 13] },
        { id: 3, name: 'Baroque & Sacred', color: '#66bb6a', cover_art_path: '', sort_order: 2, _songs: [11, 14, 15, 16] }
    ];

    var MOODS = [
        { genre: 'Classical', weight: 8, combinedGenres: ['Orchestral', 'Concerto'], similarGenres: ['Romantic', 'Symphony'] },
        { genre: 'Piano', weight: 4, combinedGenres: ['Romantic', 'Classical'], similarGenres: ['Impressionist', 'Solo'] },
        { genre: 'Baroque', weight: 4, combinedGenres: ['Sacred', 'Orchestral'], similarGenres: ['Choral', 'Concerto Grosso'] },
        { genre: 'Romantic', weight: 3, combinedGenres: ['Piano'], similarGenres: ['Classical'] }
    ];

    var totalDuration = songs.reduce(function (sum, s) { return sum + s.duration_ms; }, 0);
    var HOME_STATS = {
        total_songs: songs.length,
        total_duration_ms: totalDuration,
        top_genres: [
            { name: 'Classical', count: 9 },
            { name: 'Baroque', count: 4 },
            { name: 'Romantic', count: 2 }
        ]
    };

    var AUDIOBOOK = {
        id: 1,
        title: 'The Art of War',
        author: 'Sun Tzu',
        narrator: 'LibriVox volunteers',
        description: 'The classic Chinese treatise on strategy and tactics, in Lionel Giles\'s public-domain translation, read by LibriVox volunteers.',
        cover_art: '/covers/the-art-of-war.jpg',
        folder_path: '/books/the-art-of-war',
        duration_ms: 4337264,
        last_played: null,
        date_added: '2026-01-01T00:00:00',
        author_bio: 'Sun Tzu was an ancient Chinese military strategist, traditionally credited with The Art of War.',
        author_bio_url: '',
        book_format: 'html',
        book_path: '/books/the-art-of-war.html',
        series: '',
        book_number: 0,
        chapter_count: 7,
        wiki_description: 'The Art of War is an ancient Chinese military treatise attributed to Sun Tzu, composed of 13 chapters on strategy and tactics.',
        wiki_description_url: 'https://en.wikipedia.org/wiki/The_Art_of_War',
        chapters: [
            { id: 1, audiobook_id: 1, chapter_num: 1, title: 'I-II. Laying Plans / Waging War', file_path: '/audiobooks/art-of-war/01.ogg', start_ms: 0, duration_ms: 506775, progress_ms: 0, progress_completed: false },
            { id: 2, audiobook_id: 1, chapter_num: 2, title: 'III-IV. Attack by Stratagem / Tactical Dispositions', file_path: '/audiobooks/art-of-war/02.ogg', start_ms: 0, duration_ms: 465345, progress_ms: 0, progress_completed: false },
            { id: 3, audiobook_id: 1, chapter_num: 3, title: 'V-VI. Energy / Weak Points and Strong', file_path: '/audiobooks/art-of-war/03.ogg', start_ms: 0, duration_ms: 636656, progress_ms: 0, progress_completed: false },
            { id: 4, audiobook_id: 1, chapter_num: 4, title: 'VII-VIII. Manoeuvring / Variation of Tactics', file_path: '/audiobooks/art-of-war/04.ogg', start_ms: 0, duration_ms: 530677, progress_ms: 0, progress_completed: false },
            { id: 5, audiobook_id: 1, chapter_num: 5, title: 'IX-X. The Army on the March / Terrain', file_path: '/audiobooks/art-of-war/05.ogg', start_ms: 0, duration_ms: 882311, progress_ms: 0, progress_completed: false },
            { id: 6, audiobook_id: 1, chapter_num: 6, title: 'XI. The Nine Situations', file_path: '/audiobooks/art-of-war/06.ogg', start_ms: 0, duration_ms: 776516, progress_ms: 0, progress_completed: false },
            { id: 7, audiobook_id: 1, chapter_num: 7, title: 'XII-XIII. The Attack by Fire / The Use of Spies', file_path: '/audiobooks/art-of-war/07.ogg', start_ms: 0, duration_ms: 538984, progress_ms: 0, progress_completed: false }
        ]
    };

    var RADIO_STATIONS = [
        { stationuuid: 'demo-nightwave', name: 'Nightwave FM', url: 'https://example.invalid/nightwave', url_resolved: 'https://example.invalid/nightwave', favicon: '', country: 'Demo', bitrate: 192, tags: 'synthwave, chillout', codec: 'MP3', current_song: 'Nova Lantern - Emberline' },
        { stationuuid: 'demo-harbour', name: 'Harbour Radio', url: 'https://example.invalid/harbour', url_resolved: 'https://example.invalid/harbour', favicon: '', country: 'Demo', bitrate: 128, tags: 'indie, folk', codec: 'MP3', current_song: 'The Paper Coast - Tidal Rooms' },
        { stationuuid: 'demo-static', name: 'Static Bloom', url: 'https://example.invalid/static', url_resolved: 'https://example.invalid/static', favicon: '', country: 'Demo', bitrate: 256, tags: 'electronic, ambient', codec: 'AAC', current_song: 'Ivory Static - Signal Bloom' },
        { stationuuid: 'demo-lantern', name: 'Lantern Lounge', url: 'https://example.invalid/lantern', url_resolved: 'https://example.invalid/lantern', favicon: '', country: 'Demo', bitrate: 160, tags: 'jazz, lounge', codec: 'MP3', current_song: 'Late Night Drive' },
        { stationuuid: 'demo-drift', name: 'Drift FM', url: 'https://example.invalid/drift', url_resolved: 'https://example.invalid/drift', favicon: '', country: 'Demo', bitrate: 128, tags: 'downtempo, chill', codec: 'OGG', current_song: 'Nova Lantern - Low Tide' }
    ];

    window.__ARIA_DEMO_DATA__ = {
        artistImages: ARTIST_IMAGES,
        artistBios: ARTIST_BIOS,
        songs: songs,
        albums: albums,
        artists: artists,
        playlists: PLAYLISTS,
        moods: MOODS,
        homeStats: HOME_STATS,
        audiobook: AUDIOBOOK,
        radioStations: RADIO_STATIONS
    };
})();
