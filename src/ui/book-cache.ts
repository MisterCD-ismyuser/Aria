// ── Book Page Cache - gzip-compressed JSON via Python bridge ──
//
// Caches paginated page arrays keyed by (bookId, fileIndex, fontSize, fontFamily, pageWidth, pageHeight).
// Invalidated when font size or font family changes.

import * as bridge from '../../bridge.js';

interface CacheEntry {
    fontSize: number;
    fontFamily: string;
    pageWidth: number;
    pageHeight: number;
    pages: string[];
    totalPages: number;
    timestamp: number;
}

interface CacheFile {
    entries: CacheEntry[];
}

/**
 * Build a cache key from the pagination settings.
 */
function cacheKey(fontSize: number, fontFamily: string, pageWidth: number, pageHeight: number): string {
    return `${fontSize}_${fontFamily}_${pageWidth}_${pageHeight}`;
}

/**
 * Load cached pages for a book. Returns the matching entry or null.
 */
export async function getCachedPages(
    bookId: number,
    fileIndex: number,
    fontSize: number,
    fontFamily: string,
    pageWidth: number,
    pageHeight: number
): Promise<CacheEntry | null> {
    try {
        const raw = await bridge.getBookPageCache(bookId, fileIndex);
        if (!raw) return null;
        const data: CacheFile = JSON.parse(raw);
        if (!data.entries || !Array.isArray(data.entries)) return null;

        const key = cacheKey(fontSize, fontFamily, pageWidth, pageHeight);
        const match = data.entries.find(e =>
            e.fontSize === fontSize &&
            e.fontFamily === fontFamily &&
            e.pageWidth === pageWidth &&
            e.pageHeight === pageHeight
        );
        return match || null;
    } catch (_) {
        return null;
    }
}

/**
 * Store paginated pages in the cache for a book.
 */
export async function setCachedPages(
    bookId: number,
    fileIndex: number,
    fontSize: number,
    fontFamily: string,
    pageWidth: number,
    pageHeight: number,
    pages: string[],
    totalPages: number
): Promise<void> {
    try {
        // Load existing cache to preserve other entries
        let data: CacheFile = { entries: [] };
        try {
            const raw = await bridge.getBookPageCache(bookId, fileIndex);
            if (raw) data = JSON.parse(raw);
            if (!data.entries) data.entries = [];
        } catch (_) {}

        const key = cacheKey(fontSize, fontFamily, pageWidth, pageHeight);
        const existingIdx = data.entries.findIndex(e =>
            e.fontSize === fontSize &&
            e.fontFamily === fontFamily &&
            e.pageWidth === pageWidth &&
            e.pageHeight === pageHeight
        );

        const entry: CacheEntry = {
            fontSize, fontFamily, pageWidth, pageHeight,
            pages, totalPages,
            timestamp: Date.now(),
        };

        if (existingIdx >= 0) {
            data.entries[existingIdx] = entry;
        } else {
            data.entries.push(entry);
        }

        // Keep max 5 entries per book (oldest first)
        if (data.entries.length > 5) {
            data.entries.sort((a, b) => b.timestamp - a.timestamp);
            data.entries = data.entries.slice(0, 5);
        }

        await bridge.saveBookPageCache(bookId, JSON.stringify(data), fileIndex);
    } catch (_) {}
}

/**
 * Invalidate all cached pages for a book (called on font change).
 */
export async function invalidateBookCache(bookId: number, fileIndex: number): Promise<void> {
    try {
        await bridge.invalidateBookPageCache(bookId, fileIndex);
    } catch (_) {}
}
