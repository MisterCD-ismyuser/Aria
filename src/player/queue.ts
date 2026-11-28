// ── Play Queue - non-destructive playlist ──
//
// Songs stay in the list after playing. A cursor (_currentIndex) tracks the
// currently playing position. History is above the cursor, upcoming is below.
// Persists to config across application restarts.

export interface QueueItem {
  id?: number;
  file_path: string;
  title: string;
  artist: string;
  album: string;
  cover_art_path: string;
  duration_ms?: number;
  start_ms?: number;
  rating?: number;
  transient?: boolean;
}

export interface QueueState {
  items: QueueItem[];
  currentIndex: number;
}

type Subscriber = (state: QueueState) => void;

let _items: QueueItem[] = [];
let _currentIndex = -1;
let _subs: Set<Subscriber> = new Set();
let _persistTimer: ReturnType<typeof setTimeout> | null = null;
let _spinnerTimer: ReturnType<typeof setTimeout> | null = null;

import { hidePlaylistSpinner } from './controls/library-mini.js';

function _debounceHideSpinner(): void {
  if (_spinnerTimer) clearTimeout(_spinnerTimer);
  _spinnerTimer = setTimeout(() => hidePlaylistSpinner(), 400);
}

let _smartDjEnabled = false;
let _smartDjGenre: string | null = null;

export function isSmartDjEnabled(): boolean {
  return _smartDjEnabled;
}

export function getSmartDjGenre(): string | null {
  return _smartDjGenre;
}

export function setSmartDjGenre(genre: string | null): void {
  _smartDjGenre = genre;
}

export function toggleSmartDj(): boolean {
  _smartDjEnabled = !_smartDjEnabled;
  if (!_smartDjEnabled) {
    _smartDjGenre = null;
  }
  _persist();
  _notify();
  return _smartDjEnabled;
}

export function enableSmartDj(): void {
  _smartDjEnabled = true;
  _persist();
  _notify();
}

export function disableSmartDj(): void {
  _smartDjEnabled = false;
  _smartDjGenre = null;
  _persist();
  _notify();
}

/** Clear the entire queue and start Smart DJ with a seed + picks. */
export function smartDjStart(seed: QueueItem, picks: QueueItem[], genre: string | null = null): void {
  _items = [seed, ...picks];
  _currentIndex = 0;
  _smartDjEnabled = true;
  _smartDjGenre = genre;
  _notify();
  _debounceHideSpinner();
}

/** Refill Smart DJ - append picks not already upcoming in the queue. */
export function smartDjRefill(picks: QueueItem[]): QueueItem[] {
  // Only dedup against upcoming songs (after currentIndex), not history
  const after = _currentIndex >= 0 ? _items.slice(_currentIndex + 1) : [];
  const existing = new Set(after.map(i => i.file_path));
  const fresh = picks.filter(p => !existing.has(p.file_path));
  _items.push(...fresh);
  _notify();
  _debounceHideSpinner();
  return fresh;
}

/** Return ALL song IDs in the queue (for comprehensive exclusion). */
export function getAllQueueIds(): number[] {
  return _items.map(i => i.id || 0).filter(id => id > 0);
}

function _notify(): void {
  const state: QueueState = { items: [..._items], currentIndex: _currentIndex };
  for (const fn of _subs) fn(state);
  _persist();
}

function _persistedState(): { items: QueueItem[]; currentIndex: number; smartDjEnabled: boolean } {
  // Files opened from outside the library are session-only. Never write them
  // into the saved queue, and if one is current, restore with no current item.
  const current = _currentIndex >= 0 ? _items[_currentIndex] : undefined;
  const items = _items.filter(item => !item.transient);
  let currentIndex = -1;
  if (current && !current.transient) {
    currentIndex = items.indexOf(current);
  }
  return { items, currentIndex, smartDjEnabled: _smartDjEnabled };
}

function _persist(): void {
  if (_persistTimer) clearTimeout(_persistTimer);
  _persistTimer = setTimeout(() => {
    import("../../config.js").then(m => {
      m.set("playlist", JSON.stringify(_persistedState()));
    });
  }, 300);
}

export function saveNow(): void {
  if (_persistTimer) { clearTimeout(_persistTimer); _persistTimer = null; }
  import("../../config.js").then(m => {
    m.set("playlist", JSON.stringify(_persistedState()));
  });
}

export function restorePlaylist(): Promise<void> {
  return import("../../config.js").then(m => {
    let loadPromise: Promise<void> = Promise.resolve();
    const raw = m.get("playlist", "");
    if (!raw) return loadPromise;
    try {
      const data = JSON.parse(raw);
      // Restore Smart DJ state from playlist data
      if (data.smartDjEnabled) {
        _smartDjEnabled = true;
        // Directly update checkbox if DOM is ready
        const check = document.getElementById('lmp-smartdj-check') as HTMLInputElement | null;
        if (check) { check.checked = true; }
      }
      if (data.items && Array.isArray(data.items) && data.items.length > 0) {
        _items = data.items.map((item: any) => ({
          ...item,
          duration_ms: item.duration_ms ?? 0,
        }));
        _currentIndex = typeof data.currentIndex === "number" ? data.currentIndex : -1;
        _notify();
        // Load the current song into the player silently (paused - no audio)
        if (_currentIndex >= 0 && _currentIndex < _items.length) {
          const item = _items[_currentIndex];
          loadPromise = import("./service.js").then(s => {
            s.updateTrackMeta(item.artist, item.album);
            s.updateTrackArt(item.cover_art_path);
            s.loadTrack(item.file_path, false, false);
          });
        }
        // Look up missing durations and ratings from the database
        const missing = _items.filter(i => !i.duration_ms || (i.id && !i.rating && i.rating !== 0));
        if (missing.length) {
          import("../../bridge.js").then(bridge => {
            for (const item of missing) {
              if (item.id) {
                const raw = bridge.getSong(item.id);
                const result = raw && typeof (raw as any).then === "function" ? raw : raw;
                Promise.resolve(result).then((songJson: string) => {
                  try {
                    const song = JSON.parse(songJson);
                    if (song) {
                      if (song.duration_ms && !item.duration_ms) {
                        item.duration_ms = song.duration_ms;
                      }
                      if (item.rating === undefined && song.rating !== undefined) {
                        item.rating = song.rating;
                      }
                      _notify();
                    }
                  } catch (_) {}
                });
              }
            }
          });
        }
      }
    } catch (_) {}
    return loadPromise;
  }).catch(() => {});
}

function _toast(item: QueueItem): void {
  const el = document.createElement("div");
  el.textContent = `Queued: ${item.artist ? item.artist + " \u2014 " : ""}${item.title}`;
  el.style.cssText = "position:fixed; bottom:20px; left:50%; transform:translateX(-50%); background:var(--bg-panel); color:var(--text-main); border:1px solid var(--border); border-radius:8px; padding:8px 18px; font-size: calc(13px + var(--font-offset)); z-index:99999; box-shadow:0 2px 8px rgba(0,0,0,0.3); pointer-events:none;";
  document.body.appendChild(el);
  setTimeout(() => {
    el.style.transition = "opacity 0.3s";
    el.style.opacity = "0";
    setTimeout(() => el.remove(), 300);
  }, 2000);
}

export function addToQueue(item: QueueItem): void {
  _items.push(item);
  _notify();
  _toast(item);
  _debounceHideSpinner();
}

/** Insert an item at a specific index (for drag-and-drop insertion). */
export function insertAt(index: number, item: QueueItem): void {
  if (index < 0 || index > _items.length) index = _items.length;
  _items.splice(index, 0, item);
  if (index <= _currentIndex) _currentIndex++;
  _notify();
  _debounceHideSpinner();
}

export function insertNextInQueue(item: QueueItem): void {
  if (_currentIndex < 0) {
    _items.push(item);
  } else {
    _items.splice(_currentIndex + 1, 0, item);
  }
  _notify();
  _debounceHideSpinner();
}

/** Start playing - sets cursor to 0 if items exist. Returns the first item. */
export function startPlaying(): QueueItem | null {
  if (_items.length > 0) {
    _currentIndex = 0;
    _notify();
    return _items[0];
  }
  return null;
}

/** Advance cursor to next song. Returns the new current item or null. */
export function advance(): QueueItem | null {
  if (_currentIndex + 1 < _items.length) {
    const prev = _currentIndex;
    _currentIndex++;
    _notify();
    return _items[_currentIndex];
  }
  return null;
}

/** Insert an item after the current song and jump to it. Returns the item. */
export function insertAndAdvance(item: QueueItem): QueueItem {
  const idx = _currentIndex >= 0 && _currentIndex < _items.length
    ? _currentIndex + 1
    : _items.length;
  _items.splice(idx, 0, item);
  _currentIndex = idx;
  _notify();
  return item;
}

/** Set cursor to a specific index. Returns that item or null. */
export function setCurrent(index: number): QueueItem | null {
  if (index >= 0 && index < _items.length) {
    _currentIndex = index;
    _notify();
    return _items[index];
  }
  return null;
}

export function removeAt(index: number): void {
  if (index < 0 || index >= _items.length) return;
  _items.splice(index, 1);
  if (index < _currentIndex) _currentIndex--;
  else if (_currentIndex >= _items.length) _currentIndex = _items.length - 1;
  _notify();
}

/** Remove all items that fail the validity predicate. Returns the count of
 *  removed items. Handles cursor adjustment and notifies subscribers. */
export function removeStale(isValid: (item: QueueItem) => boolean): number {
  const toRemove: number[] = [];
  for (let i = _items.length - 1; i >= 0; i--) {
    if (!isValid(_items[i])) toRemove.push(i);
  }
  for (const idx of toRemove) {
    _items.splice(idx, 1);
    if (idx < _currentIndex) _currentIndex--;
  }
  if (_currentIndex >= _items.length) _currentIndex = _items.length - 1;
  if (toRemove.length > 0) _notify();
  return toRemove.length;
}

/** Clear the entire queue and reset the cursor. Does NOT stop playback or
 *  clear the current track - callers should handle that separately. */
export function clearQueue(): void {
  _items = [];
  _currentIndex = -1;
  _smartDjGenre = null;
  _notify();
  _persist();
}

export function move(fromIndex: number, toIndex: number): void {
  if (fromIndex === toIndex) return;
  if (fromIndex < 0 || fromIndex >= _items.length) return;
  if (toIndex < 0 || toIndex >= _items.length) return;
  const item = _items.splice(fromIndex, 1)[0];
  _items.splice(toIndex, 0, item);
  if (fromIndex === _currentIndex) {
    _currentIndex = toIndex;
  } else if (fromIndex < _currentIndex && toIndex >= _currentIndex) {
    _currentIndex--;
  } else if (fromIndex > _currentIndex && toIndex <= _currentIndex) {
    _currentIndex++;
  }
  _notify();
}

export function getQueueState(): QueueState {
  return { items: [..._items], currentIndex: _currentIndex };
}

export function hasItems(): boolean {
  return _items.length > 0;
}

export function hasUpcoming(): boolean {
  return _currentIndex + 1 < _items.length;
}

export function hasPrevious(): boolean {
  return _currentIndex > 0;
}

export function previous(): QueueItem | null {
  if (_currentIndex > 0) {
    _currentIndex--;
    _notify();
    return _items[_currentIndex];
  }
  return null;
}

export function shuffle(): void {
  if (_items.length <= 1) return;
  // Keep the current song in place, shuffle everything else
  const ci = _currentIndex;
  const before = _items.slice(0, ci);
  const after = _items.slice(ci + 1);
  const rest = before.concat(after);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  _items = rest.slice(0, ci).concat([_items[ci]], rest.slice(ci));
  _currentIndex = ci;
  _notify();
}

export function subscribe(fn: Subscriber): () => void {
  _subs.add(fn);
  fn({ items: [..._items], currentIndex: _currentIndex });
  return () => { _subs.delete(fn); };
}
