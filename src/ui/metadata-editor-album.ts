// Album tab - artist tree + album-level metadata editing
import * as bridge from '../../bridge.js';
import { clampValue, setCoverSongId, getFilterState, hasMissingMetadata, refreshAlbumSongsInList } from './metadata-editor.js';
import type { Song, FileTags } from './metadata-editor.js';
import { withDoubleClickConfirm } from './confirm-button.ts';
import { localUrl } from './shared.js';

const ALBUM_FIELDS = ['artist', 'album', 'genre', 'year', 'other_tags'] as const;
type AlbumField = (typeof ALBUM_FIELDS)[number];

const FIELD_LABELS: Record<AlbumField, string> = {
  artist: 'Artist',
  album: 'Album',
  genre: 'Genre',
  year: 'Year',
  other_tags: 'Other',
};

const FIELD_TYPES: Record<AlbumField, string> = {
  artist: 'text',
  album: 'text',
  genre: 'text',
  year: 'number',
  other_tags: 'text',
};

type Constraint = { min: number; max: number; step?: number };

const FIELD_CONSTRAINTS: Partial<Record<AlbumField, Constraint>> = {
  year: { min: 1000, max: 9999, step: 1 },
};

let _artists: { artist: string; album_count: number }[] = [];
let _albumArtist: string = '';
let _albumName: string = '';
let _albumSongId: number | null = null;
let _albumDbMeta: Record<string, unknown> | null = null;
let _albumFileTags: FileTags | null = null;
let _isMultiArtist = false;
let _initialized = false;

export function getAlbumSongId(): number | null {
  return _albumSongId;
}

export function resetAlbumState(): void {
  _albumArtist = '';
  _albumName = '';
  _albumSongId = null;
  _albumDbMeta = null;
  _albumFileTags = null;
}

export function getAlbumSearchQuery(): string {
  if (_albumArtist && _albumName) return `${_albumArtist} ${_albumName}`.trim();
  return '';
}

export function getAlbumMetadataQuery(): { artist: string; album: string } | null {
  if (_albumArtist && _albumName) return { artist: _albumArtist, album: _albumName };
  return null;
}

function constraintAttrs(field: AlbumField): string {
  const c = FIELD_CONSTRAINTS[field];
  if (!c) return '';
  const step = c.step != null ? ` step="${c.step}"` : '';
  return ` min="${c.min}" max="${c.max}"${step}`;
}

function esc(s: string): string {
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML;
}

function escAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fmtDuration(ms: number): string {
  const total = Math.floor(ms / 1000);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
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

export function initAlbumTab(): void {
  if (_initialized) return;
  _initialized = true;
  setupArtistSearch();
  setupAlbumSaveButton();
  setupAlbumWriteButton();
  setupAlbumCoverButtons();
  loadArtists();

  // Re-filter artists when metadata filter checkboxes change
  const filterMissing = document.getElementById('metadata-filter-missing') as HTMLInputElement | null;
  const filterBpm = document.getElementById('metadata-filter-bpm') as HTMLInputElement | null;
  filterMissing?.addEventListener('change', () => loadArtists());
  filterBpm?.addEventListener('change', () => loadArtists());
}

export function setupAlbumCoverButtons(): void {
  const coverSaveBtn = document.getElementById('metadata-cover-save');

  coverSaveBtn?.addEventListener('click', () => {
    if (_albumSongId == null || !_albumDbMeta) return;
    const artPath = _albumDbMeta.cover_art_path as string;
    if (!artPath) { showToast('No cover art to save'); return; }
    const raw = bridge.updateAlbumMetadata(_albumSongId, JSON.stringify({ cover_art_path: artPath }));
    function done(count: unknown): void {
      showToast(Number(count) > 0 ? 'Cover saved to album' : 'Save failed');
    }
    if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
      (raw as unknown as Promise<number>).then(done);
    } else { done(Number(raw)); }
  });

  // Note: the cover WRITE button (#metadata-cover-write) is wired up centrally
  // in setupCoverArt() in metadata-editor.ts. That single click handler dispatches
  // to the song or album flow based on the active tab, so we must NOT add a
  // second listener here - doing so causes both handlers to fire on every click.
}

export function restoreAlbumTab(
    fallbackArtist?: string,
    fallbackAlbum?: string,
    fallbackSongId?: number,
): void {
  if (_albumArtist && _albumName && _albumSongId != null) {
    selectAlbum(_albumArtist, _albumName, _albumSongId);
  } else if (fallbackArtist && fallbackAlbum && fallbackSongId != null) {
    selectAlbum(fallbackArtist, fallbackAlbum, fallbackSongId);
  }
}

export function renderAlbumPlaceholders(): void {
  const dbBody = document.getElementById('metadata-db-body');
  const fileBody = document.getElementById('metadata-file-body');
  if (!dbBody || !fileBody) return;

  let dbHtml = '';
  let fileHtml = '';
  for (const field of ALBUM_FIELDS) {
    const inputTag = `<input type="${FIELD_TYPES[field]}" value="" data-field="${field}" class="metadata-db-input" placeholder="-"${constraintAttrs(field)}>`;
    dbHtml +=
      '<tr class="metadata-row">' +
      `<td class="metadata-col-db-label">${FIELD_LABELS[field]}</td>` +
      `<td class="metadata-col-db-value">${inputTag}</td>` +
      '</tr>';
    fileHtml +=
      '<tr class="metadata-row">' +
      `<td class="metadata-col-file-label">${FIELD_LABELS[field]}</td>` +
      '<td class="metadata-col-file-value metadata-col-file-empty">-</td>' +
      '</tr>';
  }
  dbBody.innerHTML = dbHtml;
  fileBody.innerHTML = fileHtml;
}

function loadArtists(): void {
  const filter = getFilterState();
  const raw = filter.missingOnly
    ? bridge.getArtistsWithMissing(false)
    : bridge.getArtists();
  function done(json: string): void {
    try { _artists = JSON.parse(json) as { artist: string; album_count: number }[]; } catch { _artists = []; }
    renderArtistTree(_artists);
  }
  if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
    (raw as unknown as Promise<string>).then(done);
  } else {
    done(raw as string);
  }
}

function setupArtistSearch(): void {
  const input = document.getElementById('metadata-artist-search') as HTMLInputElement | null;
  if (!input) return;
  input.addEventListener('input', () => {
    const q = input.value.toLowerCase().trim();
    if (!q) { renderArtistTree(_artists); }
    else {
      renderArtistTree(_artists.filter(a => a.artist.toLowerCase().indexOf(q) !== -1));
    }
  });
}

function renderArtistTree(artists: { artist: string; album_count: number }[]): void {
  const tree = document.getElementById('metadata-album-tree');
  if (!tree) return;
  tree.innerHTML = '';
  if (artists.length === 0) {
    tree.innerHTML = '<div class="metadata-empty">No artists found</div>';
    return;
  }
  const sorted = [...artists].sort((a, b) => a.artist.toLowerCase().localeCompare(b.artist.toLowerCase()));
  for (const a of sorted) {
    const item = document.createElement('div');
    item.className = 'metadata-artist-item';
    item.innerHTML = `<span class="metadata-artist-name">${esc(a.artist)}</span><span class="metadata-artist-count">${a.album_count} albums</span>`;
    item.addEventListener('click', () => {
      // Toggle expand
      const wasOpen = item.classList.contains('open');
      document.querySelectorAll('.metadata-artist-item').forEach(el => el.classList.remove('open'));
      document.querySelectorAll('.metadata-album-item').forEach(el => {
        if ((el as HTMLElement).dataset.artist === a.artist) el.remove();
      });
      if (!wasOpen) {
        item.classList.add('open');
        loadAlbums(a.artist, item);
      }
    });
    tree.appendChild(item);
  }
}

function loadAlbums(artist: string, afterEl: HTMLElement): void {
  const filter = getFilterState();
  const raw = filter.missingOnly
    ? bridge.getAlbumsByArtistMissing(artist, false)
    : bridge.getAlbumsByArtist(artist);
  function done(json: string): void {
    try {
      const albums = JSON.parse(json) as { album: string; year: number; song_count: number; total_song_count: number; first_song_id: number; cover_art_path: string }[];
      for (const alb of albums) {
        const item = document.createElement('div');
        item.className = 'metadata-album-item';
        item.dataset.artist = artist;
        const total = alb.total_song_count || alb.song_count;
        item.innerHTML = `<span class="metadata-album-name">${esc(alb.album)}</span><span class="metadata-album-info">${alb.year || ''} · ${total} song${total !== 1 ? 's' : ''}</span>`;
        item.addEventListener('click', () => {
          selectAlbum(artist, alb.album, alb.first_song_id);
        });
        afterEl.insertAdjacentElement('afterend', item);
        afterEl = item;
      }
    } catch { /* ignore */ }
  }
  if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
    (raw as unknown as Promise<string>).then(done);
  } else {
    done(raw as string);
  }
}

function loadAndRenderAlbumSongs(album: string): void {
  const raw = bridge.getSongsByAlbum(album);
  function done(json: string): void {
    try {
      const songList = JSON.parse(json) as Song[];
      renderAlbumSongCards(songList);
    } catch {
      renderAlbumSongCards([]);
    }
  }
  if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
    (raw as unknown as Promise<string>).then(done);
  } else {
    done(raw as string);
  }
}

function renderAlbumSongCards(songs: Song[]): void {
  const grid = document.getElementById('metadata-album-songs');
  if (!grid) return;

  grid.innerHTML = '';

  // Apply missing-metadata filter if active
  const filter = getFilterState();
  const filtered = filter.missingOnly
    ? songs.filter(s => hasMissingMetadata(s, false))
    : songs;

  if (filtered.length === 0) {
    grid.innerHTML = '<div class="metadata-empty" style="grid-column:span 2; padding:12px;">No songs in album</div>';
    return;
  }

  for (const song of filtered) {
    const coverSrc = song.cover_art_path && song.cover_art_path !== 'not-found'
      ? localUrl(song.cover_art_path)
      : '';
    const dur = fmtDuration(song.duration_ms || 0);
    const artistAlbum = [song.artist || '', song.album || ''].filter(Boolean).join(' - ');

    const card = document.createElement('div');
    card.className = 'track-card';
    card.innerHTML = `
      <div class="tc-cover">
        ${coverSrc ? `<img src="${coverSrc}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><i class="album-icon" style="display:none;"></i>` : '<i class="album-icon"></i>'}
      </div>
      <div class="tc-info">
        <div class="tc-title-row">
          <span class="tc-row-left tc-title">${esc(song.title || 'Untitled')}</span>
        </div>
        <div class="tc-artist-row">
          <span class="tc-row-left">${esc(artistAlbum)}</span>
        </div>
        <div class="tc-meta-row">
          <span class="tc-row-left">${song.track_num ? '#' + song.track_num + ' · ' : ''}${song.year || ''} ${song.genre || ''}</span>
          <span class="tc-row-right">${dur}</span>
        </div>
      </div>
    `;

    card.addEventListener('click', () => {
      // Switch to tracks tab and select this song
      const tracksTab = document.querySelector('.metadata-tab[data-tab="tracks"]') as HTMLElement;
      if (tracksTab) tracksTab.click();
      setTimeout(() => {
        import('./metadata-editor.js').then(m => m.selectSongById(song.id));
      }, 50);
    });

    grid.appendChild(card);
  }

  grid.style.display = 'grid';
}

export function selectAlbum(artist: string, album: string, songId: number): void {
  _albumArtist = artist;
  _albumName = album;
  _albumSongId = songId;
  setCoverSongId(songId);
  _albumFileTags = null;

  // Highlight
  document.querySelectorAll('.metadata-album-item').forEach(el => {
    el.classList.toggle('selected', (el as HTMLElement).dataset.artist === artist && el.querySelector('.metadata-album-name')?.textContent === album);
  });

  // Load album metadata
  const rawMeta = bridge.getAlbumMetadata(album);
  function onMeta(metaJson: string): void {
    try {
      const meta = JSON.parse(metaJson) as Song | null;
      _albumDbMeta = {
        artist: _albumArtist,
        album: _albumName,
        genre: meta?.genre || '',
        year: meta?.year || null,
        other_tags: meta?.other_tags || '',
        cover_art_path: meta?.cover_art_path || '',
        file_path: (meta as Song)?.file_path || '',
      };
    } catch {
      _albumDbMeta = { artist: _albumArtist, album: _albumName, genre: '', year: null, other_tags: '', cover_art_path: '', file_path: '' };
    }
    renderAlbumTables();
    probeAlbumFileTags();
    loadAndRenderAlbumSongs(album);
    updateCoverForAlbum(album);
    // Check multi-artist
    const rawCount = bridge.getAlbumArtistCount(album);
    function onCount(json: string): void {
      try {
        const n = typeof json === 'number' ? json : parseInt(json, 10);
        _isMultiArtist = n > 1;
        if (_isMultiArtist) renderAlbumTables();
      } catch { /* ignore */ }
    }
    if (rawCount && typeof (rawCount as unknown as Promise<unknown>).then === 'function') {
      (rawCount as unknown as Promise<string>).then((v) => onCount(String(v)));
      // Also handle the number case
    } else {
      onCount(String(rawCount));
    }
  }
  if (rawMeta && typeof (rawMeta as unknown as Promise<unknown>).then === 'function') {
    (rawMeta as unknown as Promise<string>).then(onMeta);
  } else {
    onMeta(rawMeta as string);
  }

  // Show album row
  const albumRow = document.getElementById('metadata-album-row');
  if (albumRow) albumRow.style.display = '';
}

function probeAlbumFileTags(): void {
  if (!_albumDbMeta) return;
  const filePath = _albumDbMeta.file_path as string;
  if (!filePath) return;
  requestAnimationFrame(() => {
    const raw = bridge.probeFileTags(filePath);
    function setTags(tagsJson: string): void {
      try { _albumFileTags = JSON.parse(tagsJson) as FileTags; } catch { _albumFileTags = null; }
      renderAlbumTables();
    }
    if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
      (raw as unknown as Promise<string>).then(setTags, () => { _albumFileTags = null; renderAlbumTables(); });
    } else {
      setTags(raw as string);
    }
  });
}

function reloadAlbumDbMeta(): void {
  if (!_albumName) return;
  const rawMeta = bridge.getAlbumMetadata(_albumName);
  function onMeta(metaJson: string): void {
    try {
      const meta = JSON.parse(metaJson) as Song | null;
      if (meta && _albumDbMeta) {
        _albumDbMeta.genre = meta.genre || '';
        _albumDbMeta.year = meta.year || null;
        _albumDbMeta.other_tags = meta.other_tags || '';
        _albumDbMeta.cover_art_path = meta.cover_art_path || '';
        _albumDbMeta.file_path = meta.file_path || '';
      }
    } catch { /* ignore */ }
    renderAlbumTables();
    if (_albumName) loadAndRenderAlbumSongs(_albumName);
    if (_albumName && _albumArtist) refreshAlbumSongsInList(_albumArtist, _albumName);
  }
  if (rawMeta && typeof (rawMeta as unknown as Promise<unknown>).then === 'function') {
    (rawMeta as unknown as Promise<string>).then(onMeta, () => {});
  } else {
    onMeta(rawMeta as string);
  }
}

function updateCoverForAlbum(album: string): void {
  try {
    const img = document.getElementById('metadata-cover-img') as HTMLImageElement | null;
    const placeholder = document.getElementById('metadata-cover-placeholder');
    const pathEl = document.getElementById('metadata-cover-path');
    if (img) {
      const artPath = (_albumDbMeta?.cover_art_path as string) || '';
      if (artPath && artPath !== 'not-found') {
        const src = artPath.startsWith('/') ? '/local' + encodeURI(artPath) : '/local/' + encodeURI(artPath);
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
  } catch { /* ignore */ }
}

function renderAlbumTables(): void {
  const dbBody = document.getElementById('metadata-db-body');
  const fileBody = document.getElementById('metadata-file-body');

  const meta = _albumDbMeta || {};


  // DB table
  let dbHtml = '';
  let fileHtml = '';
  for (const field of ALBUM_FIELDS) {
    const dbVal = formatFieldValue(meta[field]);
    let fileVal: string | null = null;
    if (_albumFileTags && field !== 'other_tags' && field !== 'cover_art_path') {
      fileVal = formatFieldValue((_albumFileTags as Record<string, unknown>)[field]);
    }

    const mismatch = fileVal !== null && dbVal !== fileVal;

    if (field === 'artist' && _isMultiArtist) {
      dbHtml +=
        '<tr class="metadata-row">' +
        '<td class="metadata-col-db-label">Artist</td>' +
        '<td class="metadata-col-db-value"><span class="metadata-multi-artist-text">Multiple artists</span></td>' +
        '</tr>';
      fileHtml +=
        '<tr class="metadata-row">' +
        '<td class="metadata-col-file-label">Artist</td>' +
        '<td class="metadata-col-file-value metadata-col-file-empty">Per-track tags vary</td>' +
        '</tr>';
    } else {
      const inputTag = `<input type="${FIELD_TYPES[field]}" value="${escAttr(String(meta[field] ?? ''))}" data-field="${field}" class="metadata-db-input"${constraintAttrs(field)}>`;
      dbHtml +=
        `<tr class="metadata-row${mismatch ? ' metadata-row-mismatch' : ''}">` +
        `<td class="metadata-col-db-label">${FIELD_LABELS[field]}</td>` +
        `<td class="metadata-col-db-value">${inputTag}</td>` +
        '</tr>';
      fileHtml +=
        `<tr class="metadata-row${mismatch ? ' metadata-row-mismatch' : ''}">` +
        `<td class="metadata-col-file-label">${FIELD_LABELS[field]}</td>` +
        `<td class="metadata-col-file-value ${fileVal !== null ? '' : 'metadata-col-file-empty'}">${fileVal !== null ? esc(fileVal) : '-'}</td>` +
        '</tr>';
    }
  }

  dbBody.innerHTML = dbHtml;
  fileBody.innerHTML = fileHtml;

  // Wire inputs
  dbBody.querySelectorAll<HTMLInputElement>('.metadata-db-input').forEach((input) => {
    input.addEventListener('input', () => {
      const field = input.dataset.field as AlbumField | undefined;
      if (!field || !_albumDbMeta) return;
      const val = input.value.trim();
      if (FIELD_TYPES[field] === 'number') {
        _albumDbMeta[field] = val === '' ? null : Number(val);
      } else {
        _albumDbMeta[field] = val;
      }
    });
  });
}

function setupAlbumSaveButton(): void {
  const btn = document.getElementById('metadata-btn-album-save');
  if (!btn) return;
  btn.addEventListener('click', () => {
    if (!_albumDbMeta || !_albumArtist || !_albumName) return;
    const fields: Record<string, unknown> = {};
    for (const field of ALBUM_FIELDS) {
      if (field === 'artist' && _isMultiArtist) continue;
      if (_albumDbMeta[field] !== undefined) {
        fields[field] = clampValue(field as unknown as 'year', _albumDbMeta[field]);
      }
    }
    // Use any song in the album - try _albumSongId if available, otherwise use get_album_metadata's id
    if (_albumSongId == null) return;
    const raw = bridge.updateAlbumMetadata(_albumSongId, JSON.stringify(fields));
    function done(count: unknown): void {
      showToast(Number(count) > 0 ? `Applied to ${count} song${Number(count) !== 1 ? 's' : ''}` : 'No other songs in album');
      reloadAlbumDbMeta();
    }
    if (raw && typeof (raw as unknown as Promise<unknown>).then === 'function') {
      (raw as unknown as Promise<number>).then(done);
    } else {
      done(Number(raw));
    }
  });
}

function setupAlbumWriteButton(): void {
  const btn = document.getElementById('metadata-btn-album-write');
  if (!btn) return;
  withDoubleClickConfirm(
    btn,
    '<i class="fas fa-triangle-exclamation"></i> This will overwrite all file tags with the info in the data base. This cannot be undone.',
    () => {
      if (_albumSongId == null || !_albumArtist || !_albumName) return;
      // Save DB changes first
      if (_albumDbMeta) {
        const fields: Record<string, unknown> = {};
        for (const field of ALBUM_FIELDS) {
          if (field === 'artist' && _isMultiArtist) continue;
          if (_albumDbMeta[field] !== undefined) {
            fields[field] = clampValue(field as unknown as 'year', _albumDbMeta[field]);
          }
        }
        const updateRaw = bridge.updateAlbumMetadata(_albumSongId, JSON.stringify(fields));
        function onUpdate(): void {
          reloadAlbumDbMeta();
        }
        if (updateRaw && typeof (updateRaw as unknown as Promise<unknown>).then === 'function') {
        } else {
          onUpdate();
        }
      }
      // Start background write - non-blocking
      const rawTotal = bridge.startAlbumWrite(_albumSongId, 'all');
      function handleTotal(raw: unknown): void {
        let total = Number(raw);
        if (!total) {
          showToast('Write already in progress or no songs found');
          return;
        }
        btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Writing Metadata (0/' + total + ')';
        btn.style.pointerEvents = 'none';
        btn.style.opacity = '0.6';

        let prevCurrent = 0;
        const pollTimer = setInterval(() => {
          try {
            const rawState = bridge.getAlbumWriteState();
            function handleState(json: string): void {
              try {
                const state = JSON.parse(json);
                if (!state.running) {
                  clearInterval(pollTimer);
                  btn.innerHTML = '<i class="fas fa-pen-to-square"></i> Overwrite Entire Album';
                  btn.style.pointerEvents = '';
                  btn.style.opacity = '';
                  if (state.result === true) {
                    refreshAlbumFileTags();
                    showToast('Album metadata overwritten to files');
                  } else if (state.result === false) {
                    showToast('Album overwrite failed');
                  }
                  return;
                }
                if (state.current !== prevCurrent) {
                  prevCurrent = state.current;
                  btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Writing Metadata (' + state.current + '/' + state.total + ')';
                }
              } catch (_) {}
            }
            if (rawState && typeof (rawState as unknown as Promise<unknown>).then === 'function') {
              (rawState as unknown as Promise<string>).then(handleState, () => {});
            } else {
              handleState(rawState as string);
            }
          } catch (_) {}
        }, 200);
      }
      if (rawTotal && typeof (rawTotal as unknown as Promise<unknown>).then === 'function') {
        (rawTotal as unknown as Promise<unknown>).then(handleTotal);
      } else {
        handleTotal(rawTotal);
      }
    },
  );
}

export function refreshAlbumFileTags(): void {
  probeAlbumFileTags();
}

function formatFieldValue(val: unknown): string {
  if (val === null || val === undefined) return '(none)';
  if (typeof val === 'number') return String(val);
  return String(val) || '(empty)';
}
