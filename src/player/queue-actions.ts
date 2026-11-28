// ── Unified Queue Actions - single source of truth for all queue operations ──
//
// Every Play Now, Play Next, Add to Queue, and Smart DJ button in the app
// calls these functions instead of inlining queue logic. This eliminates
// inconsistencies across the codebase.

import * as service from './service.ts';
import * as bridge from '../../bridge.js';
import * as config from '../../config.js';
import {
    addToQueue,
    insertNextInQueue,
    insertAt,
    startPlaying,
    advance,
    setCurrent,
    getQueueState,
    smartDjStart,
    type QueueItem,
} from './queue.js';
import { skipAutoAdvance } from './bridge-adapter.js';

export interface Song {
    id?: number;
    file_path: string;
    title?: string;
    artist?: string;
    album?: string;
    cover_art_path?: string;
    duration_ms?: number;
    start_ms?: number;
    rating?: number;
    play_count?: number;
    exclude_from_smart_dj?: number;
    transient?: boolean;
}

/** Canonical QueueItem builder. Used by all queue actions and drop handlers. */
export function mkQueueItem(song: Song): QueueItem {
    return {
        id: song.id || 0,
        file_path: song.file_path,
        title: song.title || '',
        artist: song.artist || '',
        album: song.album || '',
        cover_art_path: song.cover_art_path || '',
        duration_ms: song.duration_ms || 0,
        start_ms: song.start_ms || 0,
        rating: song.rating ?? 0,
        exclude_from_smart_dj: song.exclude_from_smart_dj || 0,
        transient: song.transient === true,
    };
}

/** Load a queue item into the player and start playback. */
export function playItem(item: QueueItem): void {
    // If audiobook is playing, stop it first
    import("./audiobook-queue.ts").then(m => {
        if (m.isAudiobookActive()) {
            import("./audiobook-queue-actions.ts").then(ab => {
                ab.stopAudiobook();
            });
        }
    });
    service.updateTrackMeta(item.artist, item.album);
    service.updateTrackArt(item.cover_art_path);
    service.loadTrack(item.file_path, true, false, item.start_ms ?? 0);
    service.play();
}

/** Preload the next queue track into the standby mpv instance for gapless swap. */
export function preloadNextIfPossible(): void {
    const qs = getQueueState();
    const nextIdx = qs.currentIndex + 1;
    if (nextIdx < qs.items.length) {
        const next = qs.items[nextIdx];
        if (next && next.file_path) {
            service.preloadStandby(next.file_path);
        }
    }
}

/**
 * Play Now - immediately play the given song(s).
 *
 * - If the queue is active (something is playing/paused): inserts all songs
 *   in reverse order after the current cursor, then advances to the first
 *   inserted song and plays it.
 * - If the queue is idle: appends all songs, sets cursor to the first, and
 *   plays it.
 *
 * Works for a single song or an entire album/artist worth of songs.
 */
export function playNow(songs: Song[]): void {
    if (songs.length === 0) return;
    const filtered = songs.filter(s => s.file_path);
    if (filtered.length === 0) return;

    const playNowMode = config.get('play_now_mode', 'insert');
    if (playNowMode === 'smart_dj') {
        startSmartDjAction(songs, 'clicked');
        return;
    }

    const qs = getQueueState();
    if (qs.items.length > 0 && qs.currentIndex >= 0) {
        for (let i = filtered.length - 1; i >= 0; i--) {
            insertNextInQueue(mkQueueItem(filtered[i]));
        }
        skipAutoAdvance();
        const item = advance();
        if (item) playItem(item);
    } else if (qs.items.length > 0) {
        for (let i = filtered.length - 1; i >= 0; i--) {
            insertAt(0, mkQueueItem(filtered[i]));
        }
        const item = setCurrent(0);
        if (item) playItem(item);
    } else {
        for (const s of filtered) {
            addToQueue(mkQueueItem(s));
        }
        const item = startPlaying();
        if (item) playItem(item);
    }
}

/**
 * Play Next - insert song(s) after the current track without interrupting
 * playback. Falls back to appending if nothing is playing.
 *
 * For multi-song input, songs are inserted in reverse order so the first
 * song in the array ends up closest to the current cursor.
 */
export function playNext(songs: Song[]): void {
    const filtered = songs.filter(s => s.file_path);
    if (filtered.length === 0) return;

    const qs = getQueueState();
    if (qs.items.length > 0 && qs.currentIndex >= 0) {
        for (let i = filtered.length - 1; i >= 0; i--) {
            insertNextInQueue(mkQueueItem(filtered[i]));
        }
    } else {
        for (const s of filtered) {
            addToQueue(mkQueueItem(s));
        }
    }
}

/**
 * Add to Queue - append song(s) to the end of the queue.
 * Does NOT start playback. Shows a toast for the last added song.
 */
export function addToQueueAction(songs: Song[]): void {
    const filtered = songs.filter(s => s.file_path);
    if (filtered.length === 0) return;

    for (const s of filtered) {
        addToQueue(mkQueueItem(s));
    }
}

export type SmartDjSeedStrategy = 'clicked' | 'album-random' | 'artist-top20';

/**
 * Start Smart DJ with the given song(s) as context.
 *
 * Seed selection strategy:
 * - 'clicked': the first song in the array is used as the seed directly
 * - 'album-random': a random song from the array is picked as the seed
 * - 'artist-top20': the top 20 most-played songs are selected, one is
 *   picked randomly as the seed
 */
export function startSmartDjAction(songs: Song[], strategy: SmartDjSeedStrategy = 'clicked', genre?: string): void {
    const filtered = songs.filter(s => s.file_path && s.id);
    if (filtered.length === 0) return;

    let seedSong: Song;
    if (strategy === 'artist-top20') {
        const sorted = [...filtered].sort((a, b) => (b.play_count || 0) - (a.play_count || 0));
        const top20 = sorted.slice(0, 20);
        seedSong = top20[Math.floor(Math.random() * top20.length)];
    } else if (strategy === 'album-random') {
        seedSong = filtered[Math.floor(Math.random() * filtered.length)];
    } else {
        seedSong = filtered[0];
    }

    skipAutoAdvance();
    const seed = mkQueueItem(seedSong);
    const useGenreDj = !!genre;
    const raw = useGenreDj
        ? bridge.getSmartDjByGenre(genre, [])
        : bridge.getSmartDj(seedSong.id!, []);
    const result = raw && typeof raw.then === 'function' ? raw : raw;
    Promise.resolve(result).then(r => {
        try {
            const picks = JSON.parse(r || '[]');
            const items = picks.map((p: any) => mkQueueItem(p));
            smartDjStart(seed, items, genre || null);
            playItem(seed);
        } catch (_) {}
    });
}
