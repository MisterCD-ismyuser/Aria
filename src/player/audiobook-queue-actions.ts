// ── Audiobook Queue Actions - load books, play chapters ──

import * as bridge from '../../bridge.js';
import {
    getAudiobookState,
    setAudiobookState,
    getCurrentChapter,
    getChapterPosition,
    isAudiobookActive,
    type AudiobookChapter,
} from './audiobook-queue.ts';

/**
 * Load a book into the audiobook player.
 * Resumes from saved position if available.
 */
export async function loadBook(bookId: number): Promise<void> {
    const raw = await bridge.getAudiobook(bookId);
    const book = JSON.parse(raw || 'null');
    if (!book || !book.chapters || book.chapters.length === 0) return;

    const chapters: AudiobookChapter[] = book.chapters;

    // Per-chapter resume: pick the furthest chapter (highest chapter_num) that
    // has any progress. Re-listening an earlier chapter never regresses this
    // point - per-chapter bars keep every chapter's position independently.
    let resumeChapterIndex = 0;
    let resumeMs = 0;
    for (let j = chapters.length - 1; j >= 0; j--) {
        const ch = chapters[j];
        if (ch.progress_completed || (ch.progress_ms || 0) > 0) {
            resumeChapterIndex = j;
            resumeMs = ch.progress_completed
                ? (ch.duration_ms || 0)
                : Math.min(ch.progress_ms || 0, ch.duration_ms || 0);
            break;
        }
    }

    // playChapter treats the seek argument as a file-level offset, so convert
    // the chapter-relative resume position back to a file offset for M4B/CUE.
    const isMultiChapter = chapters.some(ch => ch.start_ms > 0);
    const fileSeekMs = resumeMs > 0
        ? (isMultiChapter ? (chapters[resumeChapterIndex].start_ms || 0) + resumeMs : resumeMs)
        : 0;

    setAudiobookState({
        bookId: book.id,
        bookTitle: book.title || '',
        bookAuthor: book.author || '',
        bookCover: book.cover_art || '',
        chapters,
        currentChapterIndex: resumeChapterIndex,
        isPlaying: false,
        positionMs: fileSeekMs,
    });

    // Load the chapter
    await playChapter(resumeChapterIndex, fileSeekMs);
}

/**
 * Play a specific chapter by index.
 * If seekMs is provided, seek to that position after loading.
 * opts.fresh forces a start at the chapter's beginning (auto-advance),
 * bypassing the per-chapter resume used for manual chapter clicks.
 */
export async function playChapter(index: number, seekMs?: number, opts?: { fresh?: boolean }): Promise<void> {
    const state = getAudiobookState();
    if (index < 0 || index >= state.chapters.length) return;

    // Save the outgoing chapter's progress before switching chapters.
    if (index !== state.currentChapterIndex) {
        saveCurrentChapter();
    }

    const chapter = state.chapters[index];

    // Resolve the file-level start offset. When no explicit seek is given,
    // resume a partially-listened chapter from its saved position (completed
    // and never-started chapters begin fresh) unless opts.fresh forces a
    // clean start at the chapter's beginning.
    let startMs: number;
    if (seekMs !== undefined) {
        startMs = seekMs;
    } else if (opts?.fresh) {
        startMs = chapter.start_ms;
    } else {
        const savedPos = !chapter.progress_completed && (chapter.progress_ms || 0) > 0
            ? Math.min(chapter.progress_ms || 0, chapter.duration_ms || 0)
            : 0;
        if (savedPos > 0) {
            const isMultiChapter = chapter.start_ms > 0 || chaptersShareFile();
            startMs = isMultiChapter ? (chapter.start_ms || 0) + savedPos : savedPos;
        } else {
            startMs = chapter.start_ms;
        }
    }

    setAudiobookState({
        currentChapterIndex: index,
        positionMs: startMs,
    });

    // Mark the load so boundary detection ignores stale positions that mpv
    // reports before the seek to this chapter's start lands.
    _chapterLoadAt = Date.now();

    // Ensure audiobook mode is active
    if (state.mode !== 'playing') {
        // Stop radio so the audiobook takes over the global player bar cleanly.
        if (document.body.classList.contains('radio-active')) {
            const { stopRadio } = await import('../ui/radio-browser.ts');
            stopRadio();
        }
        await bridge.startAudiobookMode();
        setAudiobookState({ mode: 'playing' });
    }

    // Load chapter into audiobook mpv
    await bridge.audiobookLoad(chapter.file_path, startMs);
    await bridge.audiobookPlay();

    setAudiobookState({ isPlaying: true });
}

/**
 * Play the current chapter (resume).
 */
export async function resumePlayback(): Promise<void> {
    const state = getAudiobookState();
    if (state.bookId === null) return;

    const chapter = getCurrentChapter();
    if (!chapter) return;

    if (state.mode !== 'playing') {
        // Stop radio so the audiobook takes over the global player bar cleanly.
        if (document.body.classList.contains('radio-active')) {
            const { stopRadio } = await import('../ui/radio-browser.ts');
            stopRadio();
        }
        await bridge.startAudiobookMode();
        setAudiobookState({ mode: 'playing' });
    }

    await bridge.audiobookLoad(chapter.file_path, chapter.start_ms);
    await bridge.audiobookPlay();

    setAudiobookState({ isPlaying: true });
}

/**
 * Toggle play/pause for the current audiobook.
 */
export function togglePlayPause(): void {
    const state = getAudiobookState();
    if (state.bookId === null) return;

    if (state.isPlaying) {
        bridge.audiobookPause();
        setAudiobookState({ isPlaying: false });
        saveCurrentChapter();
    } else {
        bridge.audiobookPlay();
        setAudiobookState({ isPlaying: true });
    }
}

/**
 * Advance to the next chapter.
 * Called automatically when a chapter ends or by user action.
 */
export async function advanceChapter(): Promise<boolean> {
    if (_advancing) return false;
    _advancing = true;
    try {
        const state = getAudiobookState();
        if (state.bookId === null) return false;

        const { pos, dur } = getChapterPosition();

        // Persist the current chapter. Completion is position-based: a spurious
        // 'ended' fires whenever playChapter interrupts the current track via
        // loadfile replace, so a partially-listened chapter must never be marked
        // complete just because we switched away from it.
        saveCurrentChapter();

        // Only treat this as a real chapter end if the position is actually at the
        // end - otherwise the track was interrupted mid-chapter by a manual switch.
        if (dur > 0 && pos < dur - 500) {
            return false;
        }

        const nextIndex = state.currentChapterIndex + 1;
        if (nextIndex >= state.chapters.length) {
            // End of book - stop audiobook mode
            setAudiobookState({ isPlaying: false, mode: 'idle' });
            await bridge.stopAudiobookMode();
            return false;
        }

        await playChapter(nextIndex, undefined, { fresh: true });
        return true;
    } finally {
        _advancing = false;
    }
}

export async function previousChapter(): Promise<void> {
    const state = getAudiobookState();
    if (state.bookId === null) return;

    const prevIndex = Math.max(0, state.currentChapterIndex - 1);
    await playChapter(prevIndex, 0);
}

export function seekChapter(positionMs: number): void {
    const state = getAudiobookState();
    const chapter = getCurrentChapter();
    if (!chapter) return;

    const isMultiChapter = chapter.start_ms > 0 || chaptersShareFile();

    if (isMultiChapter) {
        const seekTo = chapter.start_ms + Math.max(0, Math.min(positionMs, chapter.duration_ms));
        bridge.audiobookSeek(seekTo);
    } else {
        bridge.audiobookSeek(Math.max(0, Math.min(positionMs, chapter.duration_ms)));
    }
}

export function setSpeed(speed: number): void {
    const clamped = Math.max(0.5, Math.min(3, speed));
    bridge.audiobookSetSpeed(clamped);
    setAudiobookState({ speed: clamped });
    bridge.setAudiobookSpeed(clamped);
}

/** Set the audiobook volume (0.0-1.0). Remembers non-zero values for mute. */
export function setAudiobookVolume(v: number): void {
    const vol = Math.max(0, Math.min(1, v));
    const st = getAudiobookState();
    setAudiobookState({ volume: vol, lastVolume: vol > 0 ? vol : st.lastVolume });
    bridge.audiobookSetVolume(vol);
}

/** Toggle mute for the audiobook player, restoring the last non-zero volume. */
export function toggleAudiobookMute(): void {
    const st = getAudiobookState();
    if (st.volume > 0) {
        setAudiobookState({ volume: 0, lastVolume: st.volume });
        bridge.audiobookSetVolume(0);
    } else {
        const restore = st.lastVolume > 0 ? st.lastVolume : 0.5;
        setAudiobookState({ volume: restore, lastVolume: restore });
        bridge.audiobookSetVolume(restore);
    }
}

export function updatePosition(positionMs: number): void {
    setAudiobookState({ positionMs });

    // Grace period after a chapter load: mpv can report a stale position from
    // before the seek to the chapter start has landed, which would falsely look
    // like the chapter already ended and trigger a premature auto-advance.
    if (Date.now() - _chapterLoadAt < 1500) return;

    // Auto-advance at the chapter boundary. M4B books play as one continuous
    // file, so mpv never emits 'ended' at a chapter edge - detect it here
    // (150ms margin for mpv time-pos rounding). advanceChapter has a re-entry guard.
    const { pos, dur } = getChapterPosition();
    if (dur > 0 && pos >= dur - 150) {
        advanceChapter().catch(() => {});
        return;
    }

    // Throttled autosave so per-chapter progress persists during playback.
    const now = Date.now();
    if (now - _lastProgressSaveAt > 5000) {
        _lastProgressSaveAt = now;
        saveCurrentChapter();
    }
}

export { isAudiobookActive };

/**
 * Stop audiobook playback and destroy the book mpv.
 * Called when music starts playing.
 */
export async function stopAudiobook(): Promise<void> {
    const state = getAudiobookState();
    if (state.mode === 'idle') return;

    saveCurrentChapter();
    await bridge.stopAudiobookMode();
    setAudiobookState({ isPlaying: false, mode: 'idle' });
}

// ── Helpers ──

let _lastProgressSaveAt = 0;
let _advancing = false;
let _chapterLoadAt = 0;

/** Persist the current chapter's progress (chapter-relative position).
 *  Pass completed to force 100%. No-op when no book is loaded. */
export function saveCurrentChapter(completed?: boolean): void {
    const state = getAudiobookState();
    if (state.bookId === null) return;
    const chapter = getCurrentChapter();
    if (!chapter) return;

    const { pos } = getChapterPosition();
    const dur = chapter.duration_ms || 0;
    const isComplete = completed ?? (dur > 0 && pos >= dur - 500);
    const posMs = isComplete ? dur : Math.max(0, Math.min(Math.round(pos), dur));
    // Keep the in-memory chapter in sync so a later playChapter resume reads
    // the latest progress instead of the stale snapshot from book load.
    chapter.progress_ms = posMs;
    chapter.progress_completed = isComplete;
    bridge.saveChapterProgress(state.bookId, chapter.chapter_num, posMs, isComplete);
}

function chaptersShareFile(): boolean {
    const chapters = getAudiobookState().chapters;
    if (chapters.length <= 1) return false;
    const firstFile = chapters[0].file_path;
    return chapters.some(ch => ch.file_path === firstFile);
}
