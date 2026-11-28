// ── Book Sync - synchronizes audio playback with book pages ──

import { getAudiobookState, subscribeAudiobook } from '../player/audiobook-queue.ts';
import { getChapterPosition } from '../player/audiobook-queue.ts';

export interface PageBoundary {
    page: number;
    start_ms: number;
    end_ms: number;
    chapter_id?: number;
    chapter_title?: string;
}

export class BookSync {
    private _boundaries: PageBoundary[] = [];
    private _currentPage = 0;
    private _totalPages = 0;
    private _onPageChange: ((page: number) => void) | null = null;
    private _unsub: (() => void) | null = null;

    setBoundaries(boundaries: PageBoundary[]): void {
        this._boundaries = boundaries.sort((a, b) => a.start_ms - b.start_ms);
        this._totalPages = boundaries.length > 0
            ? Math.max(...boundaries.map(b => b.page))
            : 0;
    }

    setPageChangeCallback(cb: (page: number) => void): void {
        this._onPageChange = cb;
    }

    start(): void {
        this._unsub = subscribeAudiobook(() => this._checkPosition());
    }

    stop(): void {
        if (this._unsub) {
            this._unsub();
            this._unsub = null;
        }
    }

    private _checkPosition(): void {
        const { pos } = getChapterPosition();
        const newPage = this._getPageForTimestamp(pos);

        if (newPage !== this._currentPage && newPage >= 0) {
            this._currentPage = newPage;
            if (this._onPageChange) {
                this._onPageChange(newPage);
            }
        }
    }

    private _getPageForTimestamp(timestampMs: number): number {
        for (let i = this._boundaries.length - 1; i >= 0; i--) {
            if (timestampMs >= this._boundaries[i].start_ms) {
                return this._boundaries[i].page;
            }
        }
        return 0;
    }

    getPageForTimestamp(timestampMs: number): number {
        return this._getPageForTimestamp(timestampMs);
    }

    getTimestampForPage(page: number): number {
        const boundary = this._boundaries.find(b => b.page === page);
        return boundary ? boundary.start_ms : 0;
    }

    getCurrentPage(): number {
        return this._currentPage;
    }

    getTotalPages(): number {
        return this._totalPages;
    }
}
