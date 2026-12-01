// Metadata Editor - side-by-side DB vs file tag comparison for every song
import * as bridge from '../../bridge.js';
import { isReady } from '../../bridge.js';
import { applyScrollbar } from './scrollbar.js';
import { closeOnOutsideClick } from './modal-helpers.js';
import { withDoubleClickConfirm } from './confirm-button.ts';
import { localUrl } from './shared.js';
import * as config from '../../config.js';

export interface Song {
  id: number;
  title: string;
  artist: string;
  album: string;
  track_num: number | null;
  genre: string;
  year: number | null;
  bpm: number | null;
  key_signature: string;
  cover_art_path: string;
  other_tags: string;
  file_path: string;
  file_name: string;
  duration_ms: number;
  metadata_absent: number;
  [key: string]: unknown;
}

export interface FileTags {
  title: string | null;
  artist: string | null;
  album: string | null;
  track_num: number | null;
  genre: string | null;
  year: number | null;
  bpm: number | null;
  key_signature: string | null;
  cover_art_path: string | null;
}

const FIELDS = ['title', 'artist', 'album', 'track_num', 'genre', 'year', 'bpm', 'key_signature', 'other_tags'] as const;
type Field = (typeof FIELDS)[number];

const FIELD_LABELS: Record<Field, string> = {
  title: 'Title',
  artist: 'Artist',
  album: 'Album',
  track_num: 'Track#',
  genre: 'Genre',
  year: 'Year',
  bpm: 'BPM',
  key_signature: 'Key',
  other_tags: 'Other',
};

const FIELD_TYPES: Record<Field, string> = {
  title: 'text',
  artist: 'text',
  album: 'text',
  track_num: 'number',
  genre: 'text',
  year: 'number',
  bpm: 'number',
  key_signature: 'text',
  other_tags: 'text',
};

type Constraint = { min: number; max: number; step?: number };

const FIELD_CONSTRAINTS: Partial<Record<Field, Constraint>> = {
  track_num: { min: 1, max: 999, step: 1 },
  year:      { min: 1000, max: 9999, step: 1 },
  bpm:       { min: 0, max: 999, step: 0.1 },
};

let _songs: Song[] = [];
let _selectedId: number | null = null;
let _coverSongId: number | null = null;
let _lastSelectedSong: Song | null = null;
let _fileTags: FileTags | null = null;
let _dbMeta: Partial<Song> | null = null;
let _initialized = false;
let _filterMissingOnly = false;
let _filterIncludeBpm = false;
let _nextExternalId = -1;
const _externalLoading = new Set<string>();

const AUDIO_DROP_EXTS = new Set([
  ".mp3", ".flac", ".wav", ".ogg", ".oga", ".m4a", ".aac", ".wma",
  ".opus", ".aiff", ".aif", ".ape", ".m4b", ".tta", ".tak", ".wv",
  ".mka", ".w64", ".caf", ".mp1", ".mp2", ".spx", ".dsf",
]);
const IMAGE_DROP_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);

function pathExt(path: string): string {
  const clean = path.split(/[?#]/, 1)[0];
  const idx = clean.lastIndexOf(".");
  return idx >= 0 ? clean.slice(idx).toLowerCase() : "";
}

function isImagePath(path: string): boolean {
  return IMAGE_DROP_EXTS.has(pathExt(path));
}

function normalizeDropTarget(value: string): string {
  const text = String(value || "").trim();
  if (!text || text.startsWith("#")) return "";
  if (text.startsWith("file://")) {
    try {
      const url = new URL(text);
      if (url.hostname && url.hostname !== "localhost") return "";
      return decodeURIComponent(url.pathname);
    } catch (_) {
      return "";
    }
  }
  return text;
}

function dropSources(event: DragEvent): { paths: string[]; urls: string[] } {
  const paths = new Set<string>();
  const urls = new Set<string>();
  const dt = event.dataTransfer;
  if (!dt) return { paths: [], urls: [] };
  const add = (value: string) => {
    const target = normalizeDropTarget(value);
    if (!target) return;
    if (/^https?:\/\//i.test(target)) urls.add(target);
    else paths.add(target);
  };
  for (const line of (dt.getData("text/uri-list") || "").split(/\r?\n/)) add(line);
  add(dt.getData("text/plain") || "");
  for (const file of Array.from(dt.files || [])) {
    const filePath = (file as any).path;
    if (filePath) add(String(filePath));
  }
  return { paths: [...paths], urls: [...urls] };
}

async function takeNativeDropPaths(): Promise<string[]> {
  try {
    const raw = await bridge.takeNativeDrops();
    return JSON.parse(String(raw || "[]"));
  } catch (_) {
    return [];
  }
}

function setupDropSupport(): void {
  const section = document.getElementById("section-metadata");
  if (!section) return;

  const clear = () => section.classList.remove("metadata-drop-active");
  section.addEventListener("dragenter", (event) => {
    if (!event.dataTransfer) return;
    event.preventDefault();
    event.stopPropagation();
    section.classList.add("metadata-drop-active");
  });
  section.addEventListener("dragover", (event) => {
    if (!event.dataTransfer) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    section.classList.add("metadata-drop-active");
  });
  section.addEventListener("dragleave", (event) => {
    if (!section.contains(event.relatedTarget as Node)) clear();
  });
  section.addEventListener("drop", (event) => {
    console.log("[aria-player][metadata-drop] drop", {
      types: Array.from(event.dataTransfer?.types || []),
      files: Array.from(event.dataTransfer?.files || []).map((f) => (f as any).path || f.name),
    });
    const transfer = event.dataTransfer;
    if (transfer && (transfer.files.length > 0 || transfer.types.length > 0)) {
      // Metadata owns file drops while this page is open; never let them fall
      // through to the global lyrics-editor drop handler.
      event.preventDefault();
      event.stopPropagation();
    }
    const { paths } = dropSources(event);
    clear();
    // Native Qt drags are handled by __ariaNativeDrop, which receives the
    // absolute paths directly. This only covers plain browser drags.
    const isAudioPath = (path: string) => path.startsWith("/") && AUDIO_DROP_EXTS.has(pathExt(path));
    const audioPaths = paths.filter(isAudioPath);
    console.log("[aria-player][metadata-drop] browser audio", audioPaths);
    if (!audioPaths.length) return;
    try {
      const task = addExternalSongs(audioPaths);
      task.catch((err) => console.log("[aria-player][metadata-drop] add failed", String(err)));
    } catch (err) {
      console.log("[aria-player][metadata-drop] add threw", String(err));
    }
  });

  (window as any).__ariaNativeDrop = async (incoming?: string[]) => {
    const nativePaths = Array.isArray(incoming) && incoming.length
      ? incoming
      : await takeNativeDropPaths();
    console.log("[aria-player][metadata-drop] native", window.location.hash, nativePaths);
    if (!window.location.hash.startsWith("#/metadata")) return;
    const audioPaths = nativePaths.filter((path) => AUDIO_DROP_EXTS.has(pathExt(path)));
    if (audioPaths.length) {
      console.log("[aria-player][metadata-drop] native audio", audioPaths);
      try {
        addExternalSongs(audioPaths).catch((err) => console.log("[aria-player][metadata-drop] add failed", String(err)));
      } catch (err) {
        console.log("[aria-player][metadata-drop] add threw", String(err));
      }
      return;
    }
    const imagePath = nativePaths.find(isImagePath);
    if (imagePath) (window as any).__ariaApplyCoverSource?.(imagePath);
    if (!audioPaths.length && !imagePath) {
      console.log("[aria-player][metadata-drop] native ignored", nativePaths);
    }
  };
}

async function addExternalSongs(paths: string[]): Promise<void> {
  console.log("[aria-player][metadata-drop] addExternalSongs", paths);
  const fresh = paths.filter((path) => !_externalLoading.has(path));
  if (!fresh.length) return;
  fresh.forEach((path) => _externalLoading.add(path));
  try {
    const added: Song[] = [];
    for (const path of fresh) {
      const existing = _songs.find((song) => song.file_path === path);
      if (existing) {
        if (!added.length) selectSong(existing);
        continue;
      }
      let tags: Record<string, unknown> = {};
      try {
        const raw = bridge.probeFileTags(path);
        const json = raw && typeof (raw as unknown as Promise<unknown>).then === "function"
          ? await (raw as unknown as Promise<string>)
          : raw as string;
        tags = JSON.parse(json || "{}");
      } catch (_) {
        tags = {};
      }
      const fileName = path.split("/").pop() || path;
      const stem = fileName.replace(/\.[^.]+$/, "");
      const song: Song = {
        id: _nextExternalId--,
        title: String(tags.title || stem),
        artist: String(tags.artist || ""),
        album: String(tags.album || ""),
        track_num: tags.track_num == null ? null : Number(tags.track_num),
        genre: String(tags.genre || ""),
        year: tags.year == null ? null : Number(tags.year),
        bpm: tags.bpm == null ? null : Number(tags.bpm),
        key_signature: String(tags.key_signature || ""),
        cover_art_path: "",
        other_tags: "",
        file_path: path,
        file_name: fileName,
        duration_ms: 0,
        metadata_absent: 0,
      };
      _songs.push(song);
      added.push(song);
    }
    if (!added.length) return;
    renderTrackList(getFilteredSongs());
    selectSong(added[0]);
    showToast(added.length === 1 ? "External file loaded - not in library" : `${added.length} external files loaded`);
  } finally {
    fresh.forEach((path) => _externalLoading.delete(path));
  }
}

export function setCoverSongId(id: number): void {
  _coverSongId = id;
}

function getCoverSongId(): number | null {
  return _coverSongId;
}

export function initMetadataEditor(): void {
  if (_initialized) return;
  _initialized = true;

  const listBody = document.getElementById('metadata-track-list-body');
  if (listBody) listBody.innerHTML = '';

  loadSongs();
  setupSearch();
  setupMetadataFilter();
  setupSaveButton();
  setupWriteButton();
  setupCoverArt();
  setupDropSupport();
  setupMetadataSearch();
  setupSendToAlbum();
  renderEmptyTables();
  setupTabSwitching();
  updateDropHint();

  // Show track panel by default
  const trackList = document.getElementById('metadata-track-list');
  if (trackList) trackList.style.display = '';

  // If we were navigated to with a pending album selection, switch to
  // the Album tab and select that album after init is complete.
  const win = window as any;
  if (win._pendingMetadataAlbum) {
    const album = win._pendingMetadataAlbum;
    const artist = win._pendingMetadataAlbumArtist || '';
    const songId = win._pendingMetadataAlbumSongId || 0;
    delete win._pendingMetadataAlbum;
    delete win._pendingMetadataAlbumArtist;
    delete win._pendingMetadataAlbumSongId;
    setTimeout(() => switchToMetadataAlbumTab(artist, album, songId), 50);
  }
}

function setupSendToAlbum(): void {
  const btn = document.getElementById('metadata-send-to-album');
  if (!btn) return;
  btn.addEventListener('click', () => {
    if (!_lastSelectedSong) return;
    const artist = _lastSelectedSong.artist || '';
    const album = _lastSelectedSong.album || '';
    const songId = _lastSelectedSong.id || 0;
    if (!artist || !album || !songId) return;
    switchToMetadataAlbumTab(artist, album, songId);
  });
}

function setupTabSwitching(): void {
  document.querySelectorAll('.metadata-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      const tabName = (tab as HTMLElement).dataset.tab;
      document.querySelectorAll('.metadata-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');

      const trackList = document.getElementById('metadata-track-list');
      const albumList = document.getElementById('metadata-album-list');
      const trackSave = document.getElementById('metadata-track-save-wrap');
      const trackWrite = document.getElementById('metadata-track-write-wrap');
      const albumSave = document.getElementById('metadata-album-save-wrap');
      const albumWrite = document.getElementById('metadata-album-write-wrap');

      if (tabName === 'album') {
        _showAlbumTabDOM();
        switchToMetadataAlbumTab();
      } else {
        if (trackList) trackList.style.display = '';
        if (albumList) albumList.style.display = 'none';
        if (trackSave) trackSave.style.display = '';
        if (trackWrite) trackWrite.style.display = '';
        if (albumSave) albumSave.style.display = 'none';
        if (albumWrite) albumWrite.style.display = 'none';
        const bpmWrap = document.getElementById('metadata-filter-bpm-wrap');
        if (bpmWrap) bpmWrap.style.display = _filterMissingOnly ? '' : 'none';
        const albumSongs = document.getElementById('metadata-album-songs');
        if (albumSongs) albumSongs.style.display = 'none';
        const coverWriteBtn = document.getElementById('metadata-cover-write');
        if (coverWriteBtn) coverWriteBtn.innerHTML = '<i class="fas fa-pen-to-square"></i> Overwrite Cover to File';
        if (_lastSelectedSong) {
          selectSong(_lastSelectedSong);
        } else {
          renderEmptyTables();
        }
      }
      updateDropHint();
    });
  });
}

function updateDropHint(): void {
  const hint = document.getElementById('metadata-drop-hint');
  if (!hint) return;
  hint.style.display = (!_lastSelectedSong && isTracksTab()) ? '' : 'none';
}

/** Show album-tab DOM (hide track, show album panels, set labels).
 *  Pure visibility - no data loading. Idempotent. */
function _showAlbumTabDOM(): void {
  const trackList = document.getElementById('metadata-track-list');
  const albumList = document.getElementById('metadata-album-list');
  const trackSave = document.getElementById('metadata-track-save-wrap');
  const trackWrite = document.getElementById('metadata-track-write-wrap');
  const albumSave = document.getElementById('metadata-album-save-wrap');
  const albumWrite = document.getElementById('metadata-album-write-wrap');
  if (trackList) trackList.style.display = 'none';
  if (albumList) albumList.style.display = '';
  if (trackSave) trackSave.style.display = 'none';
  if (trackWrite) trackWrite.style.display = 'none';
  if (albumSave) albumSave.style.display = '';
  if (albumWrite) albumWrite.style.display = '';
  const bpmWrap = document.getElementById('metadata-filter-bpm-wrap');
  if (bpmWrap) bpmWrap.style.display = 'none';
  const albumSongs = document.getElementById('metadata-album-songs');
  if (albumSongs) albumSongs.style.display = '';
  const coverWriteBtn = document.getElementById('metadata-cover-write');
  if (coverWriteBtn) coverWriteBtn.innerHTML = '<i class="fas fa-pen-to-square"></i> Overwrite Cover to Entire Album';
  const sendToAlbumBtn = document.getElementById('metadata-send-to-album');
  if (sendToAlbumBtn) sendToAlbumBtn.style.display = 'none';
}

/** THE single entry point for switching to the album tab and loading an album.
 *  Called from:
 *    - the router (via selectAlbumInTab wrapper) when navigating to /metadata?album=...
 *    - the tab click handler when the user manually clicks the Album tab (no args → restore)
 *    - initMetadataEditor when a pending album was queued
 *
 *  No .click() is used - DOM visibility is set directly by _showAlbumTabDOM().
 *  This eliminates the microtask race between the tab handler's
 *  renderAlbumPlaceholders/restoreAlbumTab and selectAlbum. */
export async function switchToMetadataAlbumTab(
  artist?: string,
  album?: string,
  songId?: number,
): Promise<void> {
  _showAlbumTabDOM();
  // Mark the tab active (without firing the click handler)
  document.querySelectorAll('.metadata-tab').forEach(t => t.classList.remove('active'));
  const albumTab = document.querySelector('.metadata-tab[data-tab="album"]') as HTMLElement | null;
  if (albumTab) albumTab.classList.add('active');
  updateDropHint();

  const m = await import('./metadata-editor-album.ts');
  m.initAlbumTab();
  if (artist && album && songId != null && songId > 0) {
    // Programmatic album load (from router or init)
    m.selectAlbum(artist, album, songId);
  } else {
    // Manual tab click with no specific target - restore last viewed album
    m.renderAlbumPlaceholders();
    m.restoreAlbumTab(
      _lastSelectedSong?.artist || '',
      _lastSelectedSong?.album || '',
      _lastSelectedSong?.id || 0,
    );
  }
}

function resetCoverArt(): void {
  const img = document.getElementById('metadata-cover-img') as HTMLImageElement | null;
  const placeholder = document.getElementById('metadata-cover-placeholder');
  const pathEl = document.getElementById('metadata-cover-path');
  if (img) {
    img.src = '';
    img.style.display = 'none';
  }
  if (placeholder) placeholder.style.display = '';
  if (pathEl) { pathEl.textContent = 'No cover art'; pathEl.classList.add('metadata-cover-missing'); }
}

function constraintAttrs(field: Field): string {
  const c = FIELD_CONSTRAINTS[field];
  if (!c) return '';
  const step = c.step != null ? ` step="${c.step}"` : '';
  return ` min="${c.min}" max="${c.max}"${step}`;
}

function renderEmptyTables(): void {
  const dbBody = document.getElementById('metadata-db-body');
  const fileBody = document.getElementById('metadata-file-body');
  if (!dbBody || !fileBody) return;

  let dbHtml = '';
  let fileHtml = '';

  for (const field of FIELDS) {
    const inputTag = `<input type="${FIELD_TYPES[field]}" value="" data-field="${field}" class="metadata-db-input" placeholder="-"${constraintAttrs(field)}>`;
    dbHtml +=
      `<tr class="metadata-row">` +
      `<td class="metadata-col-db-label">${FIELD_LABELS[field]}</td>` +
      `<td class="metadata-col-db-value">${inputTag}</td>` +
      '</tr>';
  fileHtml +=
    '<tr class="metadata-row">' +
    '<td class="metadata-col-file-label metadata-col-file-empty">-</td>' +
    '<td class="metadata-col-file-value metadata-col-file-empty">-</td>' +
    '</tr>';
  }

  // Plays row - empty state
  dbHtml +=
    '<tr class="metadata-row">' +
    '<td class="metadata-col-db-label">Plays</td>' +
    '<td class="metadata-col-db-value"><span style="color:var(--text-muted); font-size: calc(13px + var(--font-offset));">0</span></td>' +
    '</tr>';
  fileHtml +=
    '<tr class="metadata-row">' +
    '<td class="metadata-col-file-label metadata-col-file-empty">-</td>' +
    '<td class="metadata-col-file-value metadata-col-file-empty"></td>' +
    '</tr>';

  dbBody.innerHTML = dbHtml;
  fileBody.innerHTML = fileHtml;
}

function loadSongs(): void {
  const body = document.getElementById('metadata-track-list-body');
  if (body) {
    body.innerHTML = '<div class="metadata-empty"><i class="fas fa-circle-notch fa-spin" style="margin-right:6px;"></i> Loading tracks...</div>';
  }

  if (!isReady()) {
    setTimeout(loadSongs, 100);
    return;
  }

  function done(songs: Song[]): void {
    _songs = songs;
    renderTrackList(songs);
    // Select pending song if one was queued before init
    const pid = (window as any)._pendingMetadataSongId;
    if (pid) {
      (window as any)._pendingMetadataSongId = null;
      const song = songs.find(s => s.id === pid);
      if (song) selectSong(song);
    }
  }

  const raw = bridge.getLibrary();
  if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
    (raw as unknown as Promise<string>).then(
      (json) => {
        try { done(JSON.parse(json || '[]')); } catch { done([]); }
      },
      () => done([])
    );
  } else {
    try { done(JSON.parse(raw as string)); } catch { done([]); }
  }
}

export function getFilterState(): { missingOnly: boolean; includeBpm: boolean } {
  return { missingOnly: _filterMissingOnly, includeBpm: _filterIncludeBpm };
}

/**
 * Show or hide the metadata-specific elements in the persistent right-hand
 * panel (the "now playing" sidebar). These elements - the track list, the
 * album tree, and the filter checkboxes - live inside `#now-playing-panel`
 * which is shared across all sections, so they must be explicitly toggled
 * when the user enters/leaves the metadata editor.
 *
 * Does NOT touch the checkbox `.checked` state or the search input `.value` -
 * those persist as-is. Only the visibility is toggled.
 *
 * Safe to call before initMetadataEditor() has run (all element lookups are
 * null-safe).
 */
export function setMetadataPanelVisible(visible: boolean): void {
    const trackList = document.getElementById('metadata-track-list');
    const albumList = document.getElementById('metadata-album-list');
    const filterMissingWrap = document.getElementById('metadata-filter-missing-wrap');
    const filterBpmWrap = document.getElementById('metadata-filter-bpm-wrap');
    if (trackList) trackList.style.display = visible ? '' : 'none';
    // The album sub-pane is controlled by the tab switcher, not here.
    if (albumList) albumList.style.display = 'none';
    if (filterMissingWrap) filterMissingWrap.style.display = visible ? '' : 'none';
    if (filterBpmWrap) {
        filterBpmWrap.style.display = (visible && _filterMissingOnly && isTracksTab()) ? '' : 'none';
    }
}

export function hasMissingMetadata(song: Song, includeBpm: boolean): boolean {
  if (isEmpty(song.artist) || isEmpty(song.album) || isEmpty(song.year) ||
      isEmpty(song.genre) || isEmpty(song.cover_art_path)) return true;
  if (includeBpm) {
    if (isEmpty(song.bpm) || isEmpty(song.key_signature)) return true;
  }
  return false;
}

function isEmpty(val: unknown): boolean {
  if (val == null) return true;
  if (typeof val === 'string') return val.trim() === '' || val === 'not-found';
  if (typeof val === 'number') return val === 0;
  return false;
}

/** Filter other_tags to exclude any tokens that already appear in the genre field. */
function filterOtherTags(otherTags: string | null | undefined, genre: string | null | undefined): string {
  if (!otherTags || !genre) return otherTags || '';
  const genreTokens = new Set(genre.toLowerCase().split(',').map(t => t.trim()).filter(Boolean));
  const filtered = otherTags.split(',').map(t => t.trim()).filter(t => t && !genreTokens.has(t.toLowerCase()));
  return filtered.join(', ');
}

function getFilteredSongs(): Song[] {
  const input = document.getElementById('metadata-track-search') as HTMLInputElement | null;
  const q = (input?.value || '').toLowerCase().trim();
  let songs = _songs;
  if (_filterMissingOnly) {
    songs = songs.filter(s => hasMissingMetadata(s, _filterIncludeBpm));
  }
  if (q) {
    songs = songs.filter(s =>
      s.title.toLowerCase().includes(q) ||
      s.artist.toLowerCase().includes(q) ||
      s.album.toLowerCase().includes(q) ||
      s.file_name.toLowerCase().includes(q)
    );
  }
  return songs;
}

function applyFilter(): void {
  renderTrackList(getFilteredSongs());
}

function isTracksTab(): boolean {
  const active = document.querySelector('.metadata-tab.active');
  return (active as HTMLElement)?.dataset?.tab !== 'album';
}

function setupMetadataFilter(): void {
  const cb = document.getElementById('metadata-filter-missing') as HTMLInputElement | null;
  const bpmWrap = document.getElementById('metadata-filter-bpm-wrap');
  const bpmCb = document.getElementById('metadata-filter-bpm') as HTMLInputElement | null;

  // Load persisted state
  _filterMissingOnly = config.get('metadata_filter_missing', false);
  _filterIncludeBpm = config.get('metadata_filter_include_bpm', false);

  if (cb) {
    cb.checked = _filterMissingOnly;
    cb.addEventListener('change', () => {
      _filterMissingOnly = cb.checked;
      config.set('metadata_filter_missing', _filterMissingOnly);
      if (bpmWrap) bpmWrap.style.display = (_filterMissingOnly && isTracksTab()) ? '' : 'none';
      applyFilter();
    });
  }
  if (bpmCb) {
    bpmCb.checked = _filterIncludeBpm;
    bpmCb.addEventListener('change', () => {
      _filterIncludeBpm = bpmCb.checked;
      config.set('metadata_filter_include_bpm', _filterIncludeBpm);
      applyFilter();
    });
  }
  if (bpmWrap) bpmWrap.style.display = (_filterMissingOnly && isTracksTab()) ? '' : 'none';

  if (_filterMissingOnly) applyFilter();
}

function setupSearch(): void {
  const input = document.getElementById('metadata-track-search') as HTMLInputElement | null;
  if (!input) return;
  input.addEventListener('input', () => applyFilter());
}

function renderTrackList(songs: Song[], searchQuery?: string): void {
  const body = document.getElementById('metadata-track-list-body');
  const countEl = document.getElementById('metadata-track-count');
  if (!body) return;

  body.innerHTML = '';
  if (countEl) {
    if (songs.length === 0) {
      countEl.style.display = 'none';
    } else {
      countEl.style.display = '';
      countEl.textContent = `${songs.length} song${songs.length === 1 ? '' : 's'}`;
    }
  }
  if (songs.length === 0) {
    body.innerHTML = '<div class="metadata-empty">No songs found</div>';
    return;
  }

  function wordMatchAt(text: string, q: string, idx: number): boolean {
    const before = idx > 0 ? text.charAt(idx - 1) : ' ';
    if (/\p{L}/u.test(before)) return false;
    const after = idx + q.length < text.length ? text.charAt(idx + q.length) : ' ';
    if (/\p{L}/u.test(after)) return false;
    return true;
  }

  function titleScore(text: string, q: string): number {
    // 3 = exact match (case-insensitive)
    if (text.toLowerCase() === q) return 3;
    // 2 = starts with query as a word
    const low = text.toLowerCase();
    if (low.startsWith(q) && wordMatchAt(low, q, 0)) return 2;
    // 1 = word match anywhere
    let idx = low.indexOf(q);
    while (idx !== -1) {
      if (wordMatchAt(low, q, idx)) return 1;
      idx = low.indexOf(q, idx + 1);
    }
    return 0;
  }

  const sorted = [...songs].sort((a, b) => {
    const ak = a.artist.toLowerCase() + '|' + a.title.toLowerCase();
    const bk = b.artist.toLowerCase() + '|' + b.title.toLowerCase();
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      // Sort by title score descending, then artist match, then alphabetical
      const aScore = titleScore(a.title || '', q);
      const bScore = titleScore(b.title || '', q);
      if (aScore !== bScore) return bScore - aScore;
      if (aScore > 0 && bScore > 0) return ak.localeCompare(bk);
      const aArtist = (a.artist || '').toLowerCase().indexOf(q) !== -1 ? 1 : 0;
      const bArtist = (b.artist || '').toLowerCase().indexOf(q) !== -1 ? 1 : 0;
      if (aArtist !== bArtist) return bArtist - aArtist;
      if (aArtist && bArtist) return ak.localeCompare(bk);
    }
    return ak.localeCompare(bk);
  });

  for (const song of sorted) {
    const div = document.createElement('div');
    div.className = 'metadata-track-item';
    if (song.id === _selectedId) div.classList.add('selected');
    if (song.id < 0) {
      div.classList.add('metadata-external');
      div.title = 'External file - not in library';
    }
    div.dataset.songId = String(song.id);

    div.innerHTML =
      '<div style="flex:1;min-width:0;">' +
      `<div class="metadata-track-item-title">${esc(song.title || 'Untitled')}</div>` +
      `<div class="metadata-track-item-artist">${esc(song.artist || 'Unknown Artist')}${song.album ? ' · ' + esc(song.album) : ''}</div>` +
      '</div>';

    div.addEventListener('click', () => selectSong(song));
    body.appendChild(div);
  }
}

export function selectSong(song: Song): void {
  _selectedId = song.id;
  _coverSongId = song.id;
  _lastSelectedSong = song;
  _fileTags = null;
  _dbMeta = { ...song };

  document.querySelectorAll<HTMLElement>('.metadata-track-item').forEach((el) => {
    el.classList.toggle('selected', Number(el.dataset.songId) === song.id);
  });

  renderMetadataTable(song);

  updateCoverPreview(song);
  updateDropHint();

  // Show "Send to Album Tab" button when a song with album info is selected
  const external = song.id < 0;
  const sendToAlbumBtn = document.getElementById('metadata-send-to-album');
  if (sendToAlbumBtn) {
    sendToAlbumBtn.style.display = (!external && song.artist && song.album) ? '' : 'none';
  }
  const saveBtn = document.getElementById('metadata-btn-save');
  if (saveBtn) {
    saveBtn.classList.toggle('metadata-external-disabled', external);
    saveBtn.title = external ? 'External file - use Overwrite File Metadata' : '';
  }
  const coverSaveBtn = document.getElementById('metadata-cover-save');
  if (coverSaveBtn) {
    coverSaveBtn.classList.toggle('metadata-external-disabled', external);
    coverSaveBtn.title = external ? 'External file - use Overwrite Cover to File' : '';
  }

  requestAnimationFrame(() => {
    const raw = bridge.probeFileTags(song.file_path);
    function setTags(tagsJson: string): void {
      try { _fileTags = JSON.parse(tagsJson) as FileTags; } catch { _fileTags = null; }
      renderMetadataTable(song);
    }
    if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
      (raw as unknown as Promise<string>).then(setTags, () => {
        _fileTags = null;
        renderMetadataTable(song);
      });
    } else {
      setTags(raw as string);
    }
  });
}

export function refreshSongInList(songId: number): void {
  const raw = bridge.getSong(songId);
  function onSong(json: string): void {
    try {
      const fresh = JSON.parse(json) as Song | null;
      if (!fresh) {
        return;
      }
      // Update the song in _songs
      const idx = _songs.findIndex(s => s.id === songId);
      if (idx >= 0) {
        _songs[idx] = fresh;
      }
      // If this song is currently selected, also update _dbMeta and re-render
      if (_selectedId === songId) {
        _dbMeta = { ...fresh };
        _lastSelectedSong = fresh;
        renderMetadataTable(fresh);
        updateCoverPreview(fresh);
      }
      // Re-render the track list to reflect any visible changes
      renderTrackList(getFilteredSongs());
    } catch (e) {
    }
  }
  if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
  } else {
    onSong(raw as string);
  }
}

export function refreshAlbumSongsInList(artist: string, album: string): void {
  const raw = bridge.getSongsByAlbum(album);
  function onSongs(json: string): void {
    try {
      const fresh = JSON.parse(json) as Song[];
      // Update _songs for each song in the album (in-memory only - don't re-render any tabs)
      let updated = 0;
      for (const freshSong of fresh) {
        const idx = _songs.findIndex(s => s.id === freshSong.id);
        if (idx >= 0) {
          _songs[idx] = freshSong;
          updated++;
        }
      }
      // NOTE: Intentionally NOT calling renderTrackList or renderMetadataTable here.
      // The user is in the album tab; re-rendering track-tab DOM would clobber
      // the album tab's display. The in-memory update is enough - when the user
      // switches to the track tab and selects any of these songs, the fresh
      // data is loaded via selectSong.
    } catch (e) {
    }
  }
  if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
  } else {
    onSongs(raw as string);
  }
}

export function selectSongById(id: number): void {
  const song = _songs.find(s => s.id === id);
  if (song) selectSong(song);
}

/** Wrapper for switchToMetadataAlbumTab, kept for router compatibility.
 *  The router calls this when navigating to /metadata?album=... */
export function selectAlbumInTab(artist: string, album: string, songId: number): void {
  switchToMetadataAlbumTab(artist, album, songId);
}

function renderMetadataTable(song: Song): void {
  const dbBody = document.getElementById('metadata-db-body');
  const fileBody = document.getElementById('metadata-file-body');
  const footer = document.getElementById('metadata-db-actions');
  if (!dbBody || !fileBody) return;

  const meta = _dbMeta || song;

  // DB table: filename row + editable fields
  let dbHtml =
    '<tr class="metadata-row metadata-row-file">' +
    '<td class="metadata-col-db-label">File</td>' +
    `<td class="metadata-col-db-value metadata-filename">${esc(song.file_name)}</td>` +
    '</tr>';

  // File table: filename row (empty/mirror)
  let fileHtml =
    '<tr class="metadata-row metadata-row-file">' +
    '<td class="metadata-col-file-label">File</td>' +
    `<td class="metadata-col-file-value metadata-filename">${esc(song.file_name)}</td>` +
    '</tr>';

  for (const field of FIELDS) {
    let dbVal = formatFieldValue(meta[field]);
    // Filter other_tags to exclude tokens already in genre
    if (field === 'other_tags') {
      dbVal = formatFieldValue(filterOtherTags(meta.other_tags, meta.genre));
    }
    let fileVal: string | null = null;
    if (_fileTags && field !== 'other_tags') {
      fileVal = formatFieldValue(_fileTags[field as keyof FileTags]);
    }

    const mismatch = fileVal !== null && dbVal !== fileVal;
    const inputHtml = `<input type="${FIELD_TYPES[field]}" value="${escAttr(String(meta[field] ?? ''))}" data-field="${field}" class="metadata-db-input"${constraintAttrs(field)}>`;

    dbHtml +=
      `<tr class="metadata-row${mismatch ? ' metadata-row-mismatch' : ''}">` +
      `<td class="metadata-col-db-label">${FIELD_LABELS[field]}</td>` +
      `<td class="metadata-col-db-value">${inputHtml}</td>` +
      '</tr>';

    fileHtml +=
      `<tr class="metadata-row${mismatch ? ' metadata-row-mismatch' : ''}">` +
      `<td class="metadata-col-file-label">${FIELD_LABELS[field]}</td>` +
      `<td class="metadata-col-file-value ${fileVal !== null && field !== 'other_tags' ? '' : 'metadata-col-file-empty'}">${fileVal !== null ? esc(fileVal) : '-'}</td>` +
      '</tr>';
  }

  // Plays row - database side with trash icon, file tag side with dash
  const plays = (meta as Record<string, unknown>)?.play_count ?? 0;
  dbHtml +=
    '<tr class="metadata-row">' +
    '<td class="metadata-col-db-label">Plays</td>' +
    '<td class="metadata-col-db-value" style="display:flex; align-items:center; gap:8px;">' +
    `<span style="color:var(--text-muted); font-size: calc(13px + var(--font-offset));">${plays}</span>` +
    (song.id < 0 ? '' : '<span id="metadata-clear-plays" class="metadata-plays-trash" style="color:var(--text-muted); cursor:pointer; font-size:calc(13px + var(--font-offset)); transition:color 0.15s;"><i class="fas fa-trash"></i></span>') +
    '</td>' +
    '</tr>';

  fileHtml +=
    '<tr class="metadata-row">' +
    '<td class="metadata-col-file-label metadata-col-file-empty">-</td>' +
    '<td class="metadata-col-file-value metadata-col-file-empty"></td>' +
    '</tr>';

  dbBody.innerHTML = dbHtml;
  fileBody.innerHTML = fileHtml;

  // Wire input handlers
  dbBody.querySelectorAll<HTMLInputElement>('.metadata-db-input').forEach((input) => {
    input.addEventListener('input', () => {
      const field = input.dataset.field as Field | undefined;
      if (!field || !_dbMeta) return;
      const val = input.value.trim();
      if (FIELD_TYPES[field] === 'number') {
        (_dbMeta as Record<string, unknown>)[field] = val === '' ? null : Number(val);
      } else {
        (_dbMeta as Record<string, unknown>)[field] = val;
      }
    });
  });

  // Wire trash can click for play count reset
  const trashBtn = dbBody.querySelector<HTMLElement>('#metadata-clear-plays');
  if (trashBtn) {
    let trashConfirmTimeout: number | null = null;
    trashBtn.addEventListener('click', () => {
      if (_selectedId == null) return;
      if (trashBtn.classList.contains('plays-confirming')) {
        // Second click - confirm
        if (trashConfirmTimeout) { clearTimeout(trashConfirmTimeout); trashConfirmTimeout = null; }
        trashBtn.classList.remove('plays-confirming');
        trashBtn.innerHTML = '<i class="fas fa-trash"></i>';
        bridge.clearPlayCount(_selectedId);
        const span = trashBtn.previousElementSibling as HTMLElement | null;
        if (span) span.textContent = '0';
        showToast('Play count cleared');
      } else {
        // First click - show confirm
        trashBtn.classList.add('plays-confirming');
        trashBtn.innerHTML = '<span style="color:#e74c3c;">Clear?</span>';
        trashConfirmTimeout = window.setTimeout(() => {
          trashBtn.classList.remove('plays-confirming');
          trashBtn.innerHTML = '<i class="fas fa-trash"></i>';
          trashConfirmTimeout = null;
        }, 3000);
      }
    });
  }
}

export function clampValue(field: Field, val: unknown): unknown {
  const c = FIELD_CONSTRAINTS[field];
  if (!c || val === null || val === undefined) return val;
  const n = Number(val);
  if (isNaN(n)) return val;
  return Math.max(c.min, Math.min(c.max, n));
}

function refreshFileTags(): void {
  if (_selectedId == null || !_dbMeta) return;
  const filePath = (_dbMeta as Record<string, unknown>).file_path as string;
  if (!filePath) return;
  const raw = bridge.probeFileTags(filePath);
  function setTags(tagsJson: string): void {
    try { _fileTags = JSON.parse(tagsJson) as FileTags; } catch { _fileTags = null; }
    if (_lastSelectedSong) renderMetadataTable(_lastSelectedSong);
  }
  if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
    (raw as unknown as Promise<string>).then(setTags);
  } else {
    setTags(raw as string);
  }
}

function syncSavedData(): void {
  if (!_dbMeta || _selectedId == null) return;
  // Update _songs so track list reflects saved changes
  const idx = _songs.findIndex(s => s.id === _selectedId);
  if (idx >= 0) {
    for (const field of FIELDS) {
      if (_dbMeta[field] !== undefined) {
        (_songs[idx] as Record<string, unknown>)[field] = _dbMeta[field];
      }
    }
    // Sync cover_art_path (kept out of FIELDS to avoid redundant save-button payload)
    if (_dbMeta.cover_art_path !== undefined) {
      (_songs[idx] as Record<string, unknown>)['cover_art_path'] = _dbMeta.cover_art_path;
    }
  }
  // Update _lastSelectedSong so tab restore uses fresh data
  if (_lastSelectedSong) {
    for (const field of FIELDS) {
      if (_dbMeta[field] !== undefined) {
        (_lastSelectedSong as Record<string, unknown>)[field] = _dbMeta[field];
      }
    }
    if (_dbMeta.cover_art_path !== undefined) {
      (_lastSelectedSong as Record<string, unknown>)['cover_art_path'] = _dbMeta.cover_art_path;
    }
  }
  // Re-render the track list to show updated values
  renderTrackList(_songs);
}

function setupSaveButton(): void {
  const btn = document.getElementById('metadata-btn-save');
  if (!btn) return;
  btn.addEventListener('click', () => {
    if (!_dbMeta || _selectedId == null) return;
    if (_selectedId < 0) {
      showToast('External file - use Overwrite File Metadata');
      return;
    }
    const payload: Record<string, unknown> = { id: _selectedId };
    for (const field of FIELDS) {
      if (_dbMeta[field] !== undefined) {
        payload[field] = clampValue(field, _dbMeta[field]);
      }
    }
    const raw = bridge.updateSong(JSON.stringify(payload));
    function done(ok: unknown): void {
      if (ok) syncSavedData();
      showToast(ok ? 'Saved to database' : 'Save failed');
    }
    if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
      (raw as unknown as Promise<unknown>).then(done, () => showToast('Save failed'));
    } else {
      done(raw);
    }
  });
}

function setupWriteButton(): void {
  const btn = document.getElementById('metadata-btn-write');
  if (!btn) return;
  withDoubleClickConfirm(
    btn,
    '<i class="fas fa-triangle-exclamation"></i> This will overwrite all file tags with the info in the data base. This cannot be undone.',
    () => {
      if (_selectedId == null || !_dbMeta) return;
      const external = _selectedId < 0;
      const fields: Record<string, unknown> = {};
      for (const field of FIELDS) {
        if (_dbMeta[field] !== undefined) fields[field] = clampValue(field, _dbMeta[field]);
      }
      const coverPath = String(_dbMeta.cover_art_path || "");
      let raw: unknown;
      if (external) {
        raw = bridge.writeFileMetadata(
          String(_dbMeta.file_path || ""), JSON.stringify(fields), 'all', coverPath,
        );
      } else {
        bridge.updateSong(JSON.stringify({ id: _selectedId, ...fields }));
        raw = bridge.writeSongMetadataToFile(_selectedId, 'all');
      }
      function done(ok: unknown): void {
        if (ok) {
          btn.classList.add('btn-success');
          showToast('Metadata overwritten to file');
          if (external) { syncSavedData(); refreshFileTags(); }
          else refreshFileTags();
          setTimeout(() => btn.classList.remove('btn-success'), 2000);
        } else {
          showToast('Overwrite failed');
        }
      }
      if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
        (raw as unknown as Promise<unknown>).then(done, () => showToast('Overwrite failed'));
      } else {
        done(raw);
      }
    },
  );
}

function updateCoverPreview(song: Song): void {
  const img = document.getElementById('metadata-cover-img') as HTMLImageElement | null;
  const placeholder = document.getElementById('metadata-cover-placeholder');
  const pathEl = document.getElementById('metadata-cover-path');
  if (!img) return;

  const artPath = song.cover_art_path;
  if (artPath && artPath !== 'not-found') {
    const src = localUrl(artPath);
    img.src = src;
    img.style.display = '';
    if (placeholder) placeholder.style.display = 'none';
    if (pathEl) { pathEl.textContent = artPath; pathEl.classList.remove('metadata-cover-missing'); }
  } else {
    img.style.display = 'none';
    if (placeholder) placeholder.style.display = '';
    if (pathEl) { pathEl.textContent = 'No cover art'; pathEl.classList.add('metadata-cover-missing'); }
  }
}

function setupCoverArt(): void {
  const searchBtn = document.getElementById('metadata-cover-search');
  const browseBtn = document.getElementById('metadata-cover-browse');
  const downloadBtn = document.getElementById('metadata-cover-download');
  const urlInput = document.getElementById('metadata-cover-url') as HTMLInputElement | null;

  // Modal elements
  const modal = document.getElementById('cover-search-modal') as HTMLElement | null;
  const modalInput = document.getElementById('cover-search-input') as HTMLInputElement | null;
  const modalSearchBtn = document.getElementById('cover-search-btn');
  const modalClose = document.getElementById('cover-search-close');
  const modalResults = document.getElementById('cover-search-results');
  let _modalScrollbar: { destroy: () => void } | null = null;
  let _coverSearchSeq = 0;

  function applyStagedCover(source: string): void {
    if (!_dbMeta || !source) return;
    const raw = bridge.stageCoverSource(source);
    function done(path: string): void {
      if (!path) { showToast('Could not load image'); return; }
      (_dbMeta as Record<string, unknown>).cover_art_path = path;
      updateCoverPreview(_dbMeta as Song);
      showToast('Cover art updated - save or overwrite to persist');
    }
    if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
      (raw as unknown as Promise<string>).then(done, () => showToast('Could not load image'));
    } else {
      done(String(raw || ''));
    }
  }

  (window as any).__ariaApplyCoverSource = applyStagedCover;
  const coverPreview = document.querySelector<HTMLElement>('#metadata-cover-section .metadata-cover-preview');
  if (coverPreview) {
    coverPreview.addEventListener('dragover', (event) => {
      const { paths, urls } = dropSources(event);
      const hasImage = (path: string) => path.startsWith("/") && isImagePath(path);
      if (!paths.some(hasImage) && !urls.length) return;
      event.preventDefault();
      event.stopPropagation();
      coverPreview.classList.add('metadata-cover-drop');
    });
    coverPreview.addEventListener('dragleave', (event) => {
      if (!coverPreview.contains(event.relatedTarget as Node)) {
        coverPreview.classList.remove('metadata-cover-drop');
      }
    });
    coverPreview.addEventListener('drop', (event) => {
      const { paths, urls } = dropSources(event);
      const isLocalImage = (path: string) => path.startsWith("/") && isImagePath(path);
      const source = paths.find(isLocalImage) || urls[0] || '';
      if (!source) return;
      event.preventDefault();
      event.stopPropagation();
      coverPreview.classList.remove('metadata-cover-drop');
      applyStagedCover(source);
    });
  }

  function openModal(): void {
    if (!modal || !modalInput || !modalResults) return;
    modal.style.display = 'flex';
    showLoadingThumbnails(8);
    requestAnimationFrame(() => {
      const sc = document.getElementById('cover-search-content');
      const wrap = document.getElementById('cover-search-scroll-wrap');
      if (sc && wrap && !_modalScrollbar) _modalScrollbar = applyScrollbar(sc, wrap);
    });
    const activeTab = document.querySelector<HTMLElement>('.metadata-tab.active');
    if (activeTab && activeTab.dataset.tab === 'album') {
      import('./metadata-editor-album.ts').then(m => {
        const q = m.getAlbumSearchQuery() || 'cover art';
        modalInput.value = q;
        doSearch(q);
      });
    } else {
      const song = _dbMeta;
      const q = song ? `${song.artist || ''} ${song.album || ''}`.trim() : 'cover art';
      modalInput.value = q;
      doSearch(q);
    }
  }

  function showLoadingThumbnails(count: number): void {
    if (!modalResults) return;
    let html = '';
    for (let i = 0; i < count; i++) {
      html += `<div class="cover-search-item cover-search-loading"><i class="fas fa-circle-notch fa-spin"></i></div>`;
    }
    modalResults.innerHTML = html;
  }

  function closeModal(): void {
    if (_modalScrollbar) { _modalScrollbar.destroy(); _modalScrollbar = null; }
    if (modal) modal.style.display = 'none';
  }

  function renderResults(items: { url: string; thumbnail?: string }[]): string {
    return items.map(item => {
      const thumb = item.thumbnail || item.url;
      return `<div class="cover-search-item" data-url="${escAttr(item.url)}"><img src="${escAttr(thumb)}" alt=""></div>`;
    }).join('');
  }

  function wireThumbnails(): void {
    modalResults?.querySelectorAll<HTMLElement>('.cover-search-item').forEach(el => {
      if (el.dataset.wired === "1") return;
      el.dataset.wired = "1";
      const img = el.querySelector<HTMLImageElement>("img");
      if (img) {
        img.addEventListener("error", () => {
          const full = el.dataset.url || "";
          if (full && img.src !== full) {
            img.src = full;
          } else {
            el.remove();
          }
        });
      }
      el.addEventListener('click', () => {
        const songId = getCoverSongId();
        if (songId == null) return;
        const url = el.dataset.url;
        if (!url) return;
        if (songId < 0) {
          applyStagedCover(url);
          closeModal();
          return;
        }
        const dl = bridge.downloadCoverToDisk(songId, url);
        function onDl(dlResult: string): void {
          if (dlResult) {
            const song = _dbMeta as Song | null;
            if (song) {
              (song as Record<string, unknown>).cover_art_path = dlResult;
              if (_dbMeta) (_dbMeta as Record<string, unknown>).cover_art_path = dlResult;
            }
            updateCoverPreview((_dbMeta || { cover_art_path: dlResult }) as Song);
            closeModal();
            showToast('Cover art stored locally - click Save Cover to DB to persist');
          } else {
            showToast('Download failed');
          }
        }
        if (dl && typeof (dl as unknown as Promise<unknown>).then === 'function') {
          (dl as unknown as Promise<string>).then(onDl);
        } else {
          onDl(String(dl));
        }
      });
    });
  }

  function doSearch(query: string): void {
    if (!modalResults) return;
    const seq = ++_coverSearchSeq;
    const seen = new Set<string>();
    let pending = 1 + (_coverSongId != null ? 1 : 0);
    let found = 0;
    showLoadingThumbnails(8);

    const clearLoading = () => {
      modalResults?.querySelectorAll('.cover-search-loading').forEach(el => el.remove());
    };

    const addItems = (items: { url: string; thumbnail?: string }[]) => {
      if (seq !== _coverSearchSeq || !modalResults) return;
      const fresh = items.filter((item) => {
        if (!item.url || seen.has(item.url)) return false;
        seen.add(item.url);
        return true;
      });
      if (fresh.length === 0) return;
      clearLoading();
      found += fresh.length;
      modalResults.insertAdjacentHTML("beforeend", renderResults(fresh));
      wireThumbnails();
      requestAnimationFrame(() => {
        const sc = document.getElementById('cover-search-content');
        if (sc) { sc.scrollTop = 1; sc.scrollTop = 0; }
      });
    };

    const finishSource = () => {
      if (seq !== _coverSearchSeq) return;
      pending -= 1;
      if (pending > 0) return;
      clearLoading();
      if (found === 0 && modalResults && !modalResults.querySelector('.cover-search-item')) {
        modalResults.innerHTML = '<div style="text-align:center; padding:20px; color:var(--text-muted);">No results found</div>';
      }
    };

    // 1. API results (Cover Art Archive / MusicBrainz) - from selected song
    if (_coverSongId != null) {
      try {
        const rawApi = bridge.searchCoverArt(_coverSongId);
        const onApi = (json: string): void => {
          try {
            addItems(JSON.parse(json) as { url: string; thumbnail?: string }[]);
          } catch (_) {}
          finishSource();
        };
        if (rawApi && typeof (rawApi as unknown as Promise<unknown>).then === 'function') {
          (rawApi as unknown as Promise<string>).then(onApi).catch(finishSource);
        } else {
          onApi(String(rawApi));
        }
      } catch (_) {
        finishSource();
      }
    }

    // 2. DDG image search
    try {
      const rawDdg = bridge.searchImages(query);
      const onDdg = (json: string): void => {
        try {
          addItems(JSON.parse(json) as { url: string; thumbnail?: string }[]);
        } catch (_) {}
        finishSource();
      };
      if (rawDdg && typeof (rawDdg as unknown as Promise<unknown>).then === 'function') {
        (rawDdg as unknown as Promise<string>).then(onDdg).catch(finishSource);
      } else {
        onDdg(String(rawDdg));
      }
    } catch (_) {
      finishSource();
    }
  }

  searchBtn?.addEventListener('click', openModal);
  modalClose?.addEventListener('click', closeModal);
  closeOnOutsideClick(modal, closeModal);
  modalSearchBtn?.addEventListener('click', () => {
    if (modalInput) doSearch(modalInput.value.trim() || 'cover art');
  });
  modalInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      doSearch(modalInput.value.trim() || 'cover art');
    }
  });

  browseBtn?.addEventListener('click', () => {
    if (_coverSongId == null) return;
    if (_coverSongId < 0) {
      const raw = bridge.pickCoverSource();
      const done = (path: string): void => { if (path) applyStagedCover(path); };
      if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
        (raw as unknown as Promise<string>).then(done);
      } else {
        done(String(raw || ''));
      }
      return;
    }
    const raw = bridge.pickCoverLocal(_coverSongId);
    function done(path: string): void {
      if (path) {
        const song = _dbMeta as Song | null;
        if (song) {
          (song as Record<string, unknown>).cover_art_path = path;
          if (_dbMeta) (_dbMeta as Record<string, unknown>).cover_art_path = path;
          updateCoverPreview(song);
          showToast('Cover art updated - click Save Cover to DB to persist');
        }
      }
    }
    if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
      (raw as unknown as Promise<string>).then(done);
    } else {
      done(String(raw));
    }
  });

  downloadBtn?.addEventListener('click', () => {
    if (_coverSongId == null || !urlInput) return;
    const url = urlInput.value.trim();
    if (!url) return;
    if (_coverSongId < 0) {
      applyStagedCover(url);
      urlInput.value = '';
      return;
    }
    const dl = bridge.downloadCoverToDisk(_coverSongId, url);
    function onDl(dlResult: string): void {
      if (dlResult) {
        const song = _dbMeta as Song | null;
        if (song) {
          (song as Record<string, unknown>).cover_art_path = dlResult;
          if (_dbMeta) (_dbMeta as Record<string, unknown>).cover_art_path = dlResult;
          updateCoverPreview(song);
          urlInput.value = '';
          showToast('Cover art stored locally - click Save Cover to DB to persist');
        }
      } else {
        showToast('Download failed');
      }
    }
    if (dl && typeof (dl as unknown as Promise<unknown>).then === 'function') {
      (dl as unknown as Promise<string>).then(onDl);
    } else {
      onDl(String(dl));
    }
  });

  // Cover-only save/write
  const coverSaveBtn = document.getElementById('metadata-cover-save');
  const coverWriteBtn = document.getElementById('metadata-cover-write');

  coverSaveBtn?.addEventListener('click', () => {
    if (_coverSongId == null || !_dbMeta) return;
    if (_coverSongId < 0) {
      showToast('External file - use Overwrite Cover to File');
      return;
    }
    const artPath = (_dbMeta as Record<string, unknown>).cover_art_path;
    if (!artPath) { showToast('No cover art to save'); return; }
    const raw = bridge.updateSong(JSON.stringify({ id: _coverSongId, cover_art_path: artPath }));
    function done(ok: unknown): void {
      if (ok) {
        syncSavedData();
        document.dispatchEvent(new Event('library-songs-changed'));
      }
      showToast(ok ? 'Cover saved to database' : 'Save failed');
    }
    if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
      (raw as unknown as Promise<unknown>).then(done, () => showToast('Save failed'));
    } else { done(raw); }
  });

  if (coverWriteBtn) {
    withDoubleClickConfirm(
      coverWriteBtn,
      '<i class="fas fa-triangle-exclamation"></i> This will embed the cover art into the file. This cannot be undone.',
      () => {
        const coverPath = (_dbMeta as Record<string, unknown>)?.cover_art_path as string;
        if (!coverPath) { showToast('No cover art to embed'); return; }
        if (isTracksTab()) {
          // Tracks tab - embed cover in the currently-selected track's file.
          if (_coverSongId == null || !_dbMeta) return;
          let raw: unknown;
          if (_coverSongId < 0) {
            const fields: Record<string, unknown> = {};
            for (const field of FIELDS) {
              if (_dbMeta[field] !== undefined) fields[field] = clampValue(field, _dbMeta[field]);
            }
            raw = bridge.writeFileMetadata(
              String(_dbMeta.file_path || ""), JSON.stringify(fields), 'all', coverPath,
            );
          } else {
            raw = bridge.writeSongCoverToFile(_coverSongId, coverPath);
          }
          function done(ok: unknown): void {
            if (ok) {
              showToast('Cover embedded into file');
              if (_coverSongId != null && _coverSongId < 0) syncSavedData();
              else refreshFileTags();
              // Also persist cover path to DB so it stays in sync
              if (_coverSongId != null && _coverSongId >= 0 && coverPath) {
                bridge.updateSong(JSON.stringify({ id: _coverSongId, cover_art_path: coverPath }));
                document.dispatchEvent(new Event('library-songs-changed'));
              }
            } else {
              showToast('Overwrite failed');
            }
          }
          if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
            (raw as unknown as Promise<unknown>).then(done, () => showToast('Overwrite failed'));
          } else { done(raw); }
        } else {
          // Album tab - embed cover in every file of the currently-selected album.
          import('./metadata-editor-album.ts').then(m => {
            const albumSongId = m.getAlbumSongId();
            if (albumSongId == null) return;
            const raw = bridge.writeAlbumCoverToFiles(albumSongId, coverPath);
            function done(ok: unknown): void {
              if (ok) {
                m.refreshAlbumFileTags();
                // Persist cover path to DB for all songs in the album
                if (albumSongId != null && coverPath) {
                  bridge.updateAlbumMetadata(albumSongId, JSON.stringify({ cover_art_path: coverPath }));
                  document.dispatchEvent(new Event('library-songs-changed'));
                }
              }
              showToast(ok ? 'Cover embedded into album files' : 'Overwrite failed');
            }
            if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
              (raw as unknown as Promise<unknown>).then(done, () => showToast('Overwrite failed'));
            } else { done(raw); }
          });
        }
      },
    );
  }
}

function formatFieldValue(val: unknown): string {
  if (val === null || val === undefined) return '(none)';
  if (typeof val === 'number') return String(val);
  return String(val) || '(empty)';
}

function esc(s: string): string {
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML;
}

function escAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function showToast(msg: string): void {
  const existing = document.querySelector('.metadata-toast');
  if (existing) existing.remove();

  const el = document.createElement('div');
  el.className = 'metadata-toast';
  el.textContent = msg;
  const container = document.getElementById('section-metadata') || document.body;
  container.appendChild(el);
  setTimeout(() => el.remove(), 2500);
}

// ── Metadata Search (MusicBrainz) ───────────────────────────────────

interface SearchResult {
  mbid: string;
  rg_mbid: string;
  title: string;
  artist: string;
  album: string;
  year: string;
  genres: string;
  tags: string;
  cover_url: string | null;
  source: string;
}

let _searchResults: SearchResult[] = [];
let _searchIsAlbum = false;
let _searchView: 'results' | 'fields' = 'results';
let _searchSelectedResult: SearchResult | null = null;

function setupMetadataSearch(): void {
  const btn = document.getElementById('metadata-search-btn');
  const modal = document.getElementById('metadata-search-modal');
  const closeBtn = document.getElementById('metadata-search-close');
  const cancelBtn = document.getElementById('metadata-search-cancel');
  const nextBtn = document.getElementById('metadata-search-next');
  const backBtn = document.getElementById('metadata-search-back');
  const importBtn = document.getElementById('metadata-search-import');
  const resultsEl = document.getElementById('metadata-search-results');
  const statusEl = document.getElementById('metadata-search-status');
  if (!btn || !modal || !resultsEl || !statusEl || !nextBtn || !backBtn || !importBtn) return;

  let _scrollbar: { destroy: () => void } | null = null;

  function showView(view: 'results' | 'fields'): void {
    _searchView = view;
    if (view === 'results') {
      (nextBtn as HTMLElement).style.display = '';
      (importBtn as HTMLElement).style.display = 'none';
      (backBtn as HTMLElement).style.display = 'none';
    } else {
      (nextBtn as HTMLElement).style.display = 'none';
      (importBtn as HTMLElement).style.display = '';
      (backBtn as HTMLElement).style.display = '';
    }
  }

  function openModal(): void {
    modal!.style.display = 'flex';
    statusEl!.textContent = 'Searching MusicBrainz...';
    resultsEl!.innerHTML = '<div style="text-align:center; padding:20px; color:var(--text-muted); font-size: calc(13px + var(--font-offset));"><i class="fas fa-circle-notch fa-spin"></i> Searching...</div>';
    (nextBtn as HTMLButtonElement).disabled = true;
    (importBtn as HTMLButtonElement).disabled = true;
    _searchResults = [];
    _searchSelectedResult = null;
    showView('results');

    requestAnimationFrame(() => {
      const sc = document.getElementById('metadata-search-content');
      const wrap = document.getElementById('metadata-search-scroll-wrap');
      if (sc && wrap && !_scrollbar) {
        import('../ui/scrollbar.js').then(m => {
          _scrollbar = m.applyScrollbar(sc, wrap);
        });
      }
    });

    _searchIsAlbum = !isTracksTab();
    let artist = '';
    let album = '';
    let title = '';

    if (_searchIsAlbum) {
      import('./metadata-editor-album.ts').then(m => {
        const q = m.getAlbumMetadataQuery();
        if (q) { artist = q.artist; album = q.album; }
        doSearch(artist, album, title);
      });
    } else {
      const song = _dbMeta as Song | null;
      artist = song?.artist || '';
      title = song?.title || '';
      album = song?.album || '';
      doSearch(artist, album, title);
    }
  }

  function doSearch(artist: string, album: string, title: string): void {
    const raw = bridge.searchMetadata(artist, album, title, _searchIsAlbum);
    Promise.resolve(raw).then((rawStr: string) => {
      let results: SearchResult[] = [];
      try { results = JSON.parse(rawStr || '[]'); } catch (_) { results = []; }
      // Check for service error returned by the backend
      if (results.length === 1 && (results[0] as any).error) {
        const msg = (results[0] as any).error as string;
        if (statusEl) statusEl.textContent = msg;
        resultsEl.innerHTML = `<div class="metadata-search-empty">${esc(msg)}</div>`;
        (nextBtn as HTMLButtonElement).disabled = true;
        return;
      }
      _searchResults = results;
      renderResultsList(results);
    }).catch(() => {
      _searchResults = [];
      renderResultsList([]);
    });
  }

  function renderResultsList(results: SearchResult[]): void {
    if (!resultsEl || !statusEl) return;
    if (!results.length) {
      statusEl.textContent = 'Found no metadata';
      resultsEl.innerHTML = '<div class="metadata-search-empty">Found no metadata</div>';
      (nextBtn as HTMLButtonElement).disabled = true;
      return;
    }
    statusEl.textContent = 'Found the following metadata';
    resultsEl.innerHTML = results.map((r, i) => {
      const year = r.year ? ` · ${r.year}` : '';
      const albumStr = r.album && r.album !== r.title ? ` · ${esc(r.album)}` : '';
      return `<label class="metadata-search-result">
        <input type="radio" name="metadata-search-pick" data-index="${i}">
        <div class="metadata-search-result-info">
          <div class="metadata-search-result-title">${esc(r.title)}</div>
          <div class="metadata-search-result-artist">${esc(r.artist)}</div>
          <div class="metadata-search-result-meta">${esc(r.source)}${albumStr}${year}</div>
        </div>
      </label>`;
    }).join('');

    resultsEl.querySelectorAll<HTMLInputElement>('input[type="radio"]').forEach(rb => {
      rb.addEventListener('change', () => {
        (nextBtn as HTMLButtonElement).disabled = false;
      });
    });
  }

  function goToFields(): void {
    const checked = resultsEl?.querySelector<HTMLInputElement>('input[type="radio"]:checked');
    if (!checked) return;
    const idx = parseInt(checked.dataset.index || '0', 10);
    _searchSelectedResult = _searchResults[idx] || null;
    if (!_searchSelectedResult) return;
    showView('fields');
    renderFieldsView(_searchSelectedResult);
    // Lazily fetch genres/tags for this result if they're empty
    if (_searchSelectedResult.rg_mbid && (!_searchSelectedResult.genres || !_searchSelectedResult.tags)) {
      const raw = bridge.getReleaseGroupGenres(_searchSelectedResult.rg_mbid);
      Promise.resolve(raw).then((rawStr: string) => {
        try {
          const data = JSON.parse(rawStr || '{"genres":"","tags":""}');
          if (_searchSelectedResult && (data.genres || data.tags)) {
            _searchSelectedResult.genres = data.genres || '';
            _searchSelectedResult.tags = data.tags || '';
            // Only re-render if we're still on the fields view for this result
            if (_searchView === 'fields' && _searchSelectedResult === _searchResults[idx]) {
              renderFieldsView(_searchSelectedResult);
            }
          }
        } catch (_) {}
      });
    }
  }

  function goBackToResults(): void {
    showView('results');
    renderResultsList(_searchResults);
  }

  function renderFieldsView(r: SearchResult): void {
    if (!resultsEl || !statusEl) return;
    const fields: Array<{ key: string; label: string; value: string }> = [
      { key: 'title', label: 'Title', value: r.title },
      { key: 'artist', label: 'Artist', value: r.artist },
      { key: 'album', label: 'Album', value: r.album },
      { key: 'year', label: 'Year', value: r.year },
      { key: 'genres', label: 'Genre', value: r.genres },
      { key: 'tags', label: 'Other', value: r.tags },
    ];
    const present = fields.filter(f => f.value && f.value.trim() !== '');
    if (!present.length) {
      statusEl.textContent = 'No fields to import';
      resultsEl.innerHTML = '<div class="metadata-search-empty">No fields to import</div>';
      (importBtn as HTMLButtonElement).disabled = true;
      return;
    }
    statusEl.textContent = 'Select fields to import';
    let html = `<div class="metadata-search-header-info">${esc(r.title)} - ${esc(r.artist)}</div>`;
    html += present.map(f =>
      `<label class="metadata-search-field">
        <input type="checkbox" data-field="${f.key}" checked style="cursor:pointer;">
        <div class="metadata-search-field-label">${esc(f.label)}</div>
        <div class="metadata-search-field-value">${esc(f.value)}</div>
      </label>`
    ).join('');
    resultsEl.innerHTML = html;
    (importBtn as HTMLButtonElement).disabled = false;
  }

  function closeModal(): void {
    if (_scrollbar) { _scrollbar.destroy(); _scrollbar = null; }
    if (modal) modal.style.display = 'none';
  }

  function doImport(): void {
    if (!_searchSelectedResult) return;
    const r = _searchSelectedResult;
    const checkedFields: Record<string, string> = {};
    resultsEl?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked').forEach(cb => {
      const key = cb.dataset.field || '';
      if (key === 'title') checkedFields.title = r.title;
      else if (key === 'artist') checkedFields.artist = r.artist;
      else if (key === 'album') checkedFields.album = r.album;
      else if (key === 'year') checkedFields.year = r.year;
      else if (key === 'genres') checkedFields.genres = r.genres;
      else if (key === 'tags') checkedFields.tags = r.tags;
    });

    if (_searchIsAlbum) {
      import('./metadata-editor-album.ts').then(m => {
        const songId = m.getAlbumSongId();
        if (songId == null) { showToast('No album selected'); return; }
        const fields: Record<string, unknown> = {};
        if (checkedFields.artist) fields.artist = checkedFields.artist;
        if (checkedFields.album) fields.album = checkedFields.album;
        if (checkedFields.year) fields.year = parseInt(checkedFields.year, 10) || null;
        if (checkedFields.genres) fields.genre = checkedFields.genres;
        if (checkedFields.tags) fields.other_tags = checkedFields.tags;
        const raw = bridge.updateAlbumMetadata(songId, JSON.stringify(fields));
        Promise.resolve(raw).then((count: unknown) => {
          showToast(Number(count) > 0 ? `Applied to ${count} song${Number(count) !== 1 ? 's' : ''}` : 'No other songs in album');
        });
        closeModal();
        document.dispatchEvent(new Event('library-songs-changed'));
      });
    } else {
      if (!_dbMeta || _selectedId == null) { showToast('No song selected'); return; }
      const payload: Record<string, unknown> = { id: _selectedId };
      if (checkedFields.title) payload.title = checkedFields.title;
      if (checkedFields.artist) payload.artist = checkedFields.artist;
      if (checkedFields.album) payload.album = checkedFields.album;
      if (checkedFields.year) payload.year = parseInt(checkedFields.year, 10) || null;
      if (checkedFields.genres) payload.genre = checkedFields.genres;
      if (checkedFields.tags) payload.other_tags = checkedFields.tags;
      if (_selectedId < 0) {
        if (_dbMeta) {
          for (const [k, v] of Object.entries(payload)) {
            if (k !== 'id') (_dbMeta as Record<string, unknown>)[k] = v;
          }
          syncSavedData();
          renderMetadataTable((_lastSelectedSong || _dbMeta) as Song);
        }
        showToast('Applied locally - overwrite file to save');
        closeModal();
        return;
      }
      const raw = bridge.updateSong(JSON.stringify(payload));
      Promise.resolve(raw).then((ok: unknown) => {
        if (ok) {
          if (_dbMeta) {
            for (const [k, v] of Object.entries(payload)) {
              if (k !== 'id') (_dbMeta as Record<string, unknown>)[k] = v;
            }
          }
          syncSavedData();
          showToast('Imported metadata');
        } else {
          showToast('Import failed');
        }
      });
      closeModal();
      document.dispatchEvent(new Event('library-songs-changed'));
    }
  }

  btn.addEventListener('click', () => {
    if (isTracksTab()) {
      if (_selectedId == null || !_dbMeta) {
        showToast('Please load a file or choose one from your library first');
        return;
      }
      openModal();
      return;
    }
    void import('./metadata-editor-album.ts').then((m) => {
      if (!m.getAlbumMetadataQuery()) {
        showToast('Please select an album first');
        return;
      }
      openModal();
    });
  });
  closeBtn?.addEventListener('click', closeModal);
  cancelBtn?.addEventListener('click', closeModal);
  nextBtn.addEventListener('click', goToFields);
  backBtn.addEventListener('click', goBackToResults);
  importBtn.addEventListener('click', doImport);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
}
