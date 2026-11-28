// ── Audiobook Queue - per-book chapter playback state ──
//
// Completely separate from the music queue. Each book has its own
// chapter list. Switching books saves state and resumes later.

export interface AudiobookChapter {
    id: number;
    audiobook_id: number;
    chapter_num: number;
    title: string;
    file_path: string;
    duration_ms: number;
    start_ms: number;
    has_transcription: number;
    progress_ms?: number;
    progress_completed?: boolean;
}

export type AudiobookMode = 'idle' | 'playing';

export interface AudiobookPlayerState {
    bookId: number | null;
    bookTitle: string;
    bookAuthor: string;
    bookCover: string;
    chapters: AudiobookChapter[];
    currentChapterIndex: number;
    isPlaying: boolean;
    positionMs: number;
    speed: number;
    volume: number;
    lastVolume: number;
    mode: AudiobookMode;
}

const INITIAL: AudiobookPlayerState = {
    bookId: null,
    bookTitle: '',
    bookAuthor: '',
    bookCover: '',
    chapters: [],
    currentChapterIndex: 0,
    isPlaying: false,
    positionMs: 0,
    speed: 1,
    volume: 0.5,
    lastVolume: 0.5,
    mode: 'idle',
};

let _state: AudiobookPlayerState = { ...INITIAL };
const _listeners = new Set<(s: AudiobookPlayerState) => void>();

export function getAudiobookState(): AudiobookPlayerState {
    return _state;
}

export function setAudiobookState(patch: Partial<AudiobookPlayerState>): void {
    const next = { ..._state, ...patch };
    if (shallowEqual(_state, next)) return;
    _state = next;
    for (const fn of _listeners) {
        try { fn(_state); } catch (e) { console.error('[aria-player] audiobook subscriber error', e); }
    }
}

export function subscribeAudiobook(fn: (s: AudiobookPlayerState) => void): () => void {
    _listeners.add(fn);
    fn(_state);
    return () => _listeners.delete(fn);
}

export function resetAudiobook(): void {
    setAudiobookState({ ...INITIAL });
}

/** Get the current chapter, or null if no book is loaded. */
export function getCurrentChapter(): AudiobookChapter | null {
    if (!_state.bookId || _state.chapters.length === 0) return null;
    return _state.chapters[_state.currentChapterIndex] ?? null;
}

/** Get chapter-relative position for display. */
export function getChapterPosition(): { pos: number; dur: number } {
    const chapter = getCurrentChapter();
    if (!chapter) return { pos: 0, dur: 0 };

    const file = chapter.file_path;
    const isMultiChapter = chapter.start_ms > 0 || chaptersShareFile();

    if (isMultiChapter) {
        // M4B/CUE: position is file-level, subtract chapter start
        return {
            pos: Math.max(0, _state.positionMs - chapter.start_ms),
            dur: chapter.duration_ms,
        };
    } else {
        // Individual file: position is file-level, duration is file duration
        return {
            pos: _state.positionMs,
            dur: chapter.duration_ms,
        };
    }
}

/** Check if multiple chapters share the same file (M4B or CUE). */
function chaptersShareFile(): boolean {
    const chapters = _state.chapters;
    if (chapters.length <= 1) return false;
    const firstFile = chapters[0].file_path;
    return chapters.some(ch => ch.file_path === firstFile);
}

/** Check if a book is currently loaded. */
export function isAudiobookActive(): boolean {
    return _state.bookId !== null;
}

function shallowEqual(a: AudiobookPlayerState, b: AudiobookPlayerState): boolean {
    if (a === b) return true;
    if (a.bookId !== b.bookId) return false;
    if (a.currentChapterIndex !== b.currentChapterIndex) return false;
    if (a.isPlaying !== b.isPlaying) return false;
    if (a.positionMs !== b.positionMs) return false;
    if (a.speed !== b.speed) return false;
    if (a.volume !== b.volume) return false;
    if (a.lastVolume !== b.lastVolume) return false;
    if (a.mode !== b.mode) return false;
    if (a.chapters !== b.chapters) return false;
    return true;
}
