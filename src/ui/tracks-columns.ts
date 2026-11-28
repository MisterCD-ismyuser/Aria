// ── Tracks Column Configuration ──
//
// Central registry of all track-page columns. Controls which columns appear
// in the sort header row and which metadata fields show in the expanded
// compact-view detail strip. Users toggle visibility and drag-reorder values
// in Library settings → Tracks → Visible Columns.
//
// Config schema (stored in config.json under "tracks_columns"):
//   [{ key: "artist", visible: true }, { key: "year", visible: false }, ...]
// Cover + Title are always at positions 0-1 (not in the toggle list, not in config).

import * as config from '../../config.js';
import { localUrl } from './shared.js';

export interface ColumnDef {
  key: string;
  label: string;
  sortable: boolean;
  canToggle: boolean; // false for title/cover
  cssClass: string;
  width?: number; // explicit px width (omitted for title - absorbs remaining space)
}

// ── Column Registry ──
// Title is always visible, always first, not toggleable.
// Cover is always at position 0 when visible, controlled by a dedicated toggle.
const COVER_KEY = 'cover_art_path';
const TITLE_KEY = 'title';

const REGISTRY: Record<string, ColumnDef> = {
  cover_art_path: { key: 'cover_art_path', label: '',       sortable: false, canToggle: false, cssClass: 'tracks-col-cover', width: 43 },
  title:          { key: 'title',          label: 'Title',   sortable: true,  canToggle: false, cssClass: '' },  // no width - absorbs remaining space
  artist:         { key: 'artist',         label: 'Artist',  sortable: true,  canToggle: true,  cssClass: 'tracks-col-artist', width: 139 },
  album:          { key: 'album',          label: 'Album',   sortable: true,  canToggle: true,  cssClass: 'tracks-col-album', width: 148 },
  year:           { key: 'year',           label: 'Year',    sortable: true,  canToggle: true,  cssClass: 'tracks-col-year', width: 60 },
  genre:          { key: 'genre',          label: 'Genre',   sortable: true,  canToggle: true,  cssClass: 'tracks-col-genre', width: 140 },
  duration_ms:    { key: 'duration_ms',    label: 'Time',    sortable: true,  canToggle: true,  cssClass: 'tracks-col-duration', width: 74 },
  rating:         { key: 'rating',         label: 'Rating',  sortable: true,  canToggle: true,  cssClass: 'tracks-col-rating', width: 62 },
  play_count:     { key: 'play_count',     label: 'Plays',   sortable: true,  canToggle: true,  cssClass: 'tracks-col-plays', width: 77 },
  bpm:            { key: 'bpm',            label: 'BPM',    sortable: true,  canToggle: true,  cssClass: 'tracks-col-bpm', width: 60 },
  key_signature:  { key: 'key_signature',  label: 'Key',    sortable: true,  canToggle: true,  cssClass: 'tracks-col-key', width: 60 },
};

// Order used when no config exists yet. Cover + Title are implicit at positions 0-1.
const DEFAULT_ORDER: string[] = [
  'artist', 'album', 'duration_ms', 'play_count', 'rating',
  'year', 'genre', 'bpm', 'key_signature',
];

const DEFAULT_VISIBLE = new Set(['artist', 'album', 'duration_ms', 'play_count', 'rating']);

// Metadata keys that can appear in the expanded detail strip
// (everything except title/duration/rating/cover which get special rendering)
const EXPANDABLE_META: string[] = ['year', 'genre', 'bpm', 'key_signature', 'play_count'];

// ── Config read/write ──

interface ColEntry { key: string; visible: boolean; }

function readConfig(): ColEntry[] {
  const raw = config.get('tracks_columns', null) as ColEntry[] | null;
  if (!raw || !Array.isArray(raw) || raw.length === 0) {
    // Build defaults
    return DEFAULT_ORDER.map(k => ({ key: k, visible: DEFAULT_VISIBLE.has(k) }));
  }
  // Merge with registry - drop unknown keys and cover (handled separately),
  // add missing ones at the end
  const known = new Set(Object.keys(REGISTRY));
  const seen = new Set<string>();
  const out: ColEntry[] = [];
  for (const entry of raw) {
    if (entry.key === COVER_KEY) continue; // cover handled separately
    if (known.has(entry.key) && !seen.has(entry.key)) {
      seen.add(entry.key);
      out.push({ key: entry.key, visible: !!entry.visible });
    }
  }
  for (const k of DEFAULT_ORDER) {
    if (!seen.has(k)) out.push({ key: k, visible: DEFAULT_VISIBLE.has(k) });
  }
  return out;
}

function saveConfig(entries: ColEntry[]): void {
  config.set('tracks_columns', entries);
  config.save();
  document.dispatchEvent(new Event('tracks-columns-changed'));
}

// ── Cover visibility (separate from the reorderable column list) ──

export function isCoverVisible(): boolean {
  return (config.get('tracks_cover_visible', true) as boolean);
}

export function setCoverVisible(visible: boolean): void {
  config.set('tracks_cover_visible', visible);
  config.save();
  document.dispatchEvent(new Event('tracks-columns-changed'));
}

// ── Public API ──

/** Ordered list of visible column keys. Cover is first when visible.
 *  Title is always second. Remaining columns follow the user's config order. */
export function getVisibleColumns(): string[] {
  const entries = readConfig();
  const visible = entries.filter(e => e.visible).map(e => e.key);
  const result: string[] = [];
  if (isCoverVisible()) result.push(COVER_KEY);
  result.push(TITLE_KEY, ...visible);
  return result;
}

/** Return entries for the settings drag-reorder list (excludes title, excludes cover). */
export function getColumnEntries(): ColEntry[] {
  return readConfig().filter(e => {
    const def = REGISTRY[e.key];
    return def && def.canToggle;
  });
}

/** Set visibility of a column by key, persist, dispatch change event. */
export function setColumnVisible(key: string, visible: boolean): void {
  const entries = readConfig();
  const e = entries.find(x => x.key === key);
  if (e) { e.visible = visible; saveConfig(entries); }
}

/** Reorder: move a column from one index to another in the config array. */
export function reorderColumn(fromIdx: number, toIdx: number): void {
  const entries = readConfig();
  if (fromIdx < 0 || fromIdx >= entries.length || toIdx < 0 || toIdx >= entries.length) return;
  const [moved] = entries.splice(fromIdx, 1);
  entries.splice(toIdx, 0, moved);
  saveConfig(entries);
}

/** Save column entries directly (key + visible pairs). Used by the inline column editor. */
export function saveColumnEntries(entries: { key: string; visible: boolean }[]): void {
  saveConfig(entries);
}

/** Return the column definition (label, sortable, cssClass) for a key. */
export function getColumnDef(key: string): ColumnDef | undefined {
  if (key === TITLE_KEY) return { key: TITLE_KEY, label: 'Title', sortable: true, canToggle: false, cssClass: '' };
  return REGISTRY[key];
}

// ── HTML renderers ──

function escHtml(s: string): string {
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

function formatDuration(ms: number): string {
  if (!ms) return '--:--';
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** Render the <th> elements for the sort header row. */
export function renderHeaderHTML(): string {
  const keys = getVisibleColumns();
  return keys.map(key => {
    const def = getColumnDef(key);
    if (!def) return '';
    const colAttr = ` data-col="${key}"`;
    const sortAttr = def.sortable ? ` data-sort="${key}"` : '';
    const widthAttr = def.width ? ` style="width:${def.width}px"` : '';
    return `<th class="${def.cssClass}"${colAttr}${sortAttr}${widthAttr}>${def.label}</th>`;
  }).join('');
}

/** Render a single cell's inner HTML for a given song + column key.
 *  Returns the <td> inner content (not the <td> tag itself - helpful
 *  because rating needs special post-render wiring done in tracks.js). */
export function renderCellContent(song: any, colKey: string): string {
  switch (colKey) {
    case 'title': {
      return `<span class="track-cell-text">${escHtml(song.title || 'Unknown')}</span>`;
    }
    case 'cover_art_path': {
      const src = song.cover_art_path && song.cover_art_path !== 'not-found'
        ? localUrl(song.cover_art_path)
        : '';
      return `<div class="tracks-cover-wrap">${src
        ? `<img src="${src}" class="tracks-cover-thumb" style="width:28px;height:28px;border-radius:2px;object-fit:cover;display:block;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><i class="album-icon" style="display:none;width:28px;height:28px;color:var(--text-muted);"></i>`
        : `<i class="album-icon" style="width:28px;height:28px;color:var(--text-muted);"></i>`}</div>`;
    }
    case 'artist':
      return `<span class="track-cell-text track-link" data-artist="${escHtml(song.artist || '')}">${escHtml(song.artist || 'Unknown')}</span>`;
    case 'album':
      return `<span class="track-cell-text track-link" data-album="${escHtml(song.album || '')}" data-artist="${escHtml(song.artist || '')}">${escHtml(song.album || '')}</span>`;
    case 'year':
      return String(song.year || '');
    case 'genre': {
      const g = song.genre || '';
      if (!g) return '';
      return g.split(',').filter((t: string) => t.trim()).map((t: string) => `<span class="track-link" onclick="event.stopPropagation(); navigateToTracks('${escHtml(t.trim())}')">${escHtml(t.trim())}</span>`).join(', ');
    }
    case 'duration_ms':
      return formatDuration(song.duration_ms || 0);
    case 'rating': {
      const heartClass = song.rating === 2 ? 'active' : '';
      const brokenClass = song.rating === 1 ? 'active' : '';
      return `<span class="heart-icon ${heartClass}" data-rating="2" title="Like"><i class="fas fa-heart"></i></span><span class="heart-icon ${brokenClass}" data-rating="1" title="Dislike"><i class="fas fa-heart-crack"></i></span>`;
    }
    case 'play_count': {
      const plays = song.play_count || 0;
      return `${plays} play${plays !== 1 ? 's' : ''}`;
    }
    case 'bpm':
      return song.bpm ? `${Math.round(song.bpm)}` : '';
    case 'key_signature':
      return escHtml(song.key_signature || '') || escHtml(song.key || '');
    default:
      return '';
  }
}

/** Render the full <td> cells for a row as one HTML string. */
export function renderRowCellsHTML(song: any): string {
  const keys = getVisibleColumns();
  return keys.map(key => {
    const def = getColumnDef(key);
    const cls = def ? def.cssClass : '';
    const widthAttr = def.width ? ` style="width:${def.width}px"` : '';
    return `<td class="${cls}"${widthAttr}>${renderCellContent(song, key)}</td>`;
  }).join('');
}

/** Render the expanded detail-strip inner HTML.
 *  Shows metadata fields NOT already visible as columns, plus the
 *  cover thumbnail if it's not a visible column.
 *  Returns the inner HTML of the .track-expanded div. */
export function renderExpandedHTML(song: any): string {
  const visible = new Set(getVisibleColumns());

  // Cover thumbnail (only when cover column is off)
  const showCover = !visible.has('cover_art_path');
  const coverSrc = song.cover_art_path && song.cover_art_path !== 'not-found'
    ? localUrl(song.cover_art_path)
    : '';

  const coverHTML = showCover
    ? `<div class="te-cover">${coverSrc
        ? `<img src="${coverSrc}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><i class="album-icon" style="display:none;"></i>`
        : `<i class="album-icon"></i>`}</div>`
    : '';

  // Metadata spans for fields not already visible as columns
  const metaParts: string[] = [];
  for (const k of EXPANDABLE_META) {
    if (visible.has(k)) continue; // already shown as a column - skip
    let text = '';
    if (k === 'year') {
      const v = song.year || '';
      if (v) text = String(v);
    } else if (k === 'genre') {
      const v = song.genre || '';
      if (v) text = v.split(',').filter((t: string) => t.trim()).map((t: string) => `<span class="track-link" onclick="event.stopPropagation(); navigateToTracks('${escHtml(t.trim())}')">${escHtml(t.trim())}</span>`).join(', ');
    } else if (k === 'bpm') {
      const v = song.bpm;
      if (v) text = `${Math.round(v)} BPM`;
    } else if (k === 'key_signature') {
      const v = song.key_signature || song.key || '';
      if (v) text = String(v);
    } else if (k === 'play_count') {
      const v = song.play_count || 0;
      if (v) text = `${v} play${v !== 1 ? 's' : ''}`;
    }
    if (text) metaParts.push(`<span>${text}</span>`);
  }

  const metaHTML = metaParts.length
    ? metaParts.join('')
    : '<span style="color:var(--text-muted);">No additional metadata</span>';

  return coverHTML + `<div class="te-info">${metaHTML}</div>`;
}