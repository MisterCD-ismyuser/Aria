import { $, saveFileToDB } from './db.js';
import { detectFormat, detectSegments, parseContent, parseMetadata, autoFillWords } from './parser.js';
import { S, pushHistory, markClean } from './state.js';
import * as bridge from './bridge.js';
import * as config from './config.js';
import { getState as getPlayerState } from './src/player-store.js';
import { syncFormatSelector } from './export.js';
function handleLyricsFile(f) {
  if(!f) return;

  const r=new FileReader();
  r.onload=ev=>{
    const result = ev.target.result;
    let content;
    if (result instanceof ArrayBuffer) {
      content = new TextDecoder().decode(result);
    } else {
      content = result;
    }
    const fmt=detectFormat(f.name, content);
    // Video subtitle formats are import-only; save/export them as LRC.
    const IMPORT_ONLY = ['srv1', 'srv2', 'srv3', 'srv3_karaoke',
                         'srt', 'vtt', 'vtt_karaoke'];
    S.lastImportFormat = IMPORT_ONLY.includes(fmt) ? 'lrc' : fmt;
    
    const segments = detectSegments(content, fmt);
    if (segments.length > 1) {
        showImportSegmentsModal(segments, fmt, f);
        return;
    }
    
    processImportedContent(content, fmt, f);
  };
  r.readAsArrayBuffer(f);
}

let pendingSegments = [];
let pendingFormat = '';
let pendingFile = null;

function showImportSegmentsModal(segments, format, file) {
    pendingSegments = segments;
    pendingFormat = format;
    pendingFile = file;
    const list = $('import-segments-list');
    list.innerHTML = '';
    
    let maxLines = -1, primaryIdx = 0;
    let minLines = Infinity, refIdx = -1;
    const parsed = segments.map(seg => parseContent(seg, format));

    parsed.forEach((cues, i) => {
        if (cues.length > maxLines) { maxLines = cues.length; primaryIdx = i; }
    });
    parsed.forEach((cues, i) => {
        if (i !== primaryIdx && cues.length < minLines && cues.length > 0) { minLines = cues.length; refIdx = i; }
    });

    segments.forEach((seg, i) => {
        const cues = parsed[i];
        const div = document.createElement('div');
        div.className = 'segment-item';
        div.style = 'display:grid; grid-template-columns: 1fr 60px 60px 70px; gap:10px; align-items:center; padding:10px 12px; background:var(--bg-dark); border:1px solid var(--border); border-radius:8px;';
        
        div.innerHTML = `
            <div style="display:flex; flex-direction:column; gap:2px; cursor:pointer; flex:1;" onclick="applyImportSegment(${i})">
                <span style="font-weight:600; font-size: calc(13px + var(--font-offset)); color:var(--text-main);">Segment ${i+1}</span>
                <span style="font-size: calc(11px + var(--font-offset)); color:var(--text-muted);">${cues.length} lines detected</span>
            </div>
            <div style="text-align:center;"><input type="radio" name="seg-primary" value="${i}" ${i===primaryIdx?'checked':''}></div>
            <div style="text-align:center;"><input type="radio" name="seg-ref" value="${i}" ${i===refIdx?'checked':''}></div>
            <div style="text-align:center; padding-left:10px;">
                <button class="btn btn-sm" style="padding: 4px 8px; font-size: calc(10px + var(--font-offset));" onclick="applyImportSegment(${i})" title="Quick Load this segment only">Load</button>
            </div>
        `;
        list.appendChild(div);
    });
    
    $('import-segments-modal').style.display = 'flex';
}

function applyImportSegment(index) {
    const content = index === -1 ? pendingSegments.join('\n\n') : pendingSegments[index];
    processImportedContent(content, pendingFormat, pendingFile);
    $('import-segments-modal').style.display = 'none';
    pendingFile = null;
}

function processImportedContent(content, fmt, fileObj = null) {
    if (fileObj) {
        S.lastLyricsFile = fileObj;
        saveFileToDB('lastLyrics', fileObj);
        S.lyricsFullname = fileObj.name;
        S.lyricsFilename = fileObj.name.replace(/\.[^/.]+$/, "");
        
        if (!S.audioFilename || S.originalFilename === 'lyrics') {
            S.originalFilename = S.lyricsFilename;
        }
    }

    S.lines=parseContent(content,fmt);
    // Plain-text lyrics carry no timestamps (parseTXT defaults to 2s/line).
    // Evenly spread them across the current track's duration when available.
    if (fmt === 'txt') {
        const dur = getPlayerState().track?.durationMs || 0;
        const n = S.lines.length;
        if (dur > 0 && n > 0) {
            const step = dur / n;
            S.lines.forEach((l, i) => {
                l.startMs = Math.round(i * step);
                l.endMs = Math.round((i + 1) * step);
            });
        }
    }
    const meta = parseMetadata(content, fmt);
    autoFillWords(S.lines);
    (async () => { const { normalizeLines } = await import('./init.js'); normalizeLines(S.lines); })();
    let wid=1; S.lines.forEach(l=>{if(l.words)l.words.forEach(w=>w.id=wid++);});

    // Attach the current-language translation (if any) to each line so the
    // editor can show/edit it inline.
    (async () => {
        try {
            const track = getPlayerState().track;
            const trackFile = (track && track.path) ? track.path.split('/').pop() : '';
            // Only attach when the loaded lyrics belong to the current track
            // (avoid attaching the wrong song's translation on a stray import).
            if (track && track.id != null && S.audioFullname === trackFile) {
                const cached = await bridge.getLyricsTranslation(track.id);
                if (cached) {
                    const parts = cached.split('\n');
                    S.lines.forEach((l, i) => {
                        const t = (parts[i] || '').trim();
                        l.translation = t;
                        l.translationEnabled = !!t;
                    });
                }
            }
        } catch (e) { /* non-fatal */ }
        // Snapshot AFTER the translation attach so the load baseline includes
        // translations (undo/redo of a translation edit must not lose them).
        pushHistory();
        markClean();
        // Re-render so the per-line translation toggles/inputs show up.
        try { const { renderTimeline } = await import('./script.js'); renderTimeline(); } catch (e) {}
    })();

    (async () => { const { renderTimeline } = await import('./script.js'); renderTimeline(); })();
    syncFormatSelector();
}

$('import-segments-all').onclick = () => applyImportSegment(-1);
$('import-segments-close-top').onclick = () => {
    $('import-segments-modal').style.display = 'none';
    pendingFile = null;
};
// Smart merge was removed - the button is dead code

$('input-lyrics').onchange=e=>{
  handleLyricsFile(e.target.files[0]);
  e.target.value = "";
};

const LRCLIB_API = 'https://lrclib.net/api/v2';

function prefillLRCLibFields() {
    let track = '', artist = '';
    const name = S.audioFilename || S.originalFilename;
    if (name && name !== 'lyrics') {
        const dashIdx = name.indexOf(' - ');
        if (dashIdx > 0 && dashIdx < name.length - 3) {
            artist = name.slice(0, dashIdx).trim();
            track = name.slice(dashIdx + 3).trim();
        } else {
            track = name.trim();
        }
    }
    $('lrclib-track').value = track;
    $('lrclib-artist').value = artist;
    $('lrclib-album').value = '';
}

function showLRCLibModal() {
    prefillLRCLibFields();
    $('lrclib-results').style.display = 'none';
    $('lrclib-results-list').innerHTML = '';
    $('lrclib-status').style.display = 'none';
    $('lrclib-modal').style.display = 'flex';
    setTimeout(() => $('lrclib-track').focus(), 100);
}

function hideLRCLibModal() {
    $('lrclib-modal').style.display = 'none';
}

async function searchLRCLib() {
    const track = $('lrclib-track').value.trim();
    const artist = $('lrclib-artist').value.trim();
    const album = $('lrclib-album').value.trim();

    if (!track) {
        $('lrclib-status').textContent = 'Please enter a track name.';
        $('lrclib-status').style.display = 'block';
        return;
    }

    const q = [track, artist, album].filter(Boolean).join(' ');

    const list = $('lrclib-results-list');
    list.innerHTML = '<div class="lrclib-result-loading"><i class="fas fa-spinner fa-spin"></i> Searching LRCLIB...</div>';
    $('lrclib-results').style.display = 'block';
    $('lrclib-status').style.display = 'none';

    try {
        const raw = bridge.searchLRCLib(q);
        const resultsStr = (raw && typeof raw.then === 'function') ? await raw : raw;
        const results = JSON.parse(resultsStr || '[]');
        if (!results || results.length === 0) {
            list.innerHTML = '<div class="lrclib-result-error">No results found. Try different search terms.</div>';
            return;
        }

        const exactMatch = results.find(r => {
            const tMatch = r.trackName && r.trackName.toLowerCase() === track.toLowerCase();
            const aMatch = !artist || (r.artistName && r.artistName.toLowerCase() === artist.toLowerCase());
            return tMatch && aMatch;
        });
        if (exactMatch && results.length === 1 || exactMatch && artist) {
            list.innerHTML = '<div class="lrclib-result-loading"><i class="fas fa-spinner fa-spin"></i> Found match!</div>';
            if (hasWordLevelData(exactMatch)) {
                pendingLRCLibResult = exactMatch;
                showWordLevelChoice();
            } else {
                doLRCLibImport(exactMatch, 'line');
            }
            return;
        }

        renderLRCLibResults(results);
    } catch (err) {
        list.innerHTML = `<div class="lrclib-result-error"><i class="fas fa-exclamation-triangle"></i> Search failed: ${err.message}</div>`;
    }
}

let lastLRCLibResults = null;
let pendingLRCLibResult = null;

function onLoadClick(result, e) {
    if (e) e.stopPropagation();
    if (hasWordLevelData(result)) {
        pendingLRCLibResult = result;
        showWordLevelChoice();
    } else {
        doLRCLibImport(result, 'line');
    }
}

function hasWordLevelData(result) {
    return !!result.hasWordSync ||
        !!(result.lyricsfile && /words:\s*\n\s+-/.test(result.lyricsfile));
}

async function fetchLRCLibRecord(summary) {
    if (!summary) return null;
    if (summary.syncedLyrics || summary.plainLyrics || summary.lyricsfile) {
        return summary; // v1 fallback already returned the full record
    }
    if (!summary.id) return summary;
    try {
        const raw = bridge.fetchLRCLib(summary.id);
        const json = (raw && typeof raw.then === 'function') ? await raw : raw;
        const full = JSON.parse(json || '{}');
        return (full && full.id) ? full : summary;
    } catch (_) {
        return summary;
    }
}

function showWordLevelChoice() {
    const list = $('lrclib-results-list');
    list.innerHTML = `
        <div style="text-align:center; padding:12px 0;">
            <div style="font-size: calc(14px + var(--font-offset)); font-weight:600; margin-bottom:8px; color:var(--accent);">
                <i class="fas fa-microchip"></i> Word-Level Timings Available
            </div>
            <p style="font-size: calc(12px + var(--font-offset)); color:var(--text-muted); margin-bottom:14px; line-height:1.5;">
                This track includes word-level sync data from LRCLIB.<br>
                Choose how to import:
            </p>
            <div style="display:flex; gap:8px; justify-content:center; flex-wrap:wrap;">
                <button class="btn btn-primary" id="lrclib-import-word"><i class="fas fa-align-left"></i> Word-Level Sync</button>
                <button class="btn" id="lrclib-import-line"><i class="fas fa-list"></i> Line-Level Only</button>
                <button class="btn" id="lrclib-back-results"><i class="fas fa-arrow-left"></i> Back</button>
            </div>
        </div>
    `;
    $('lrclib-import-word').onclick = () => doLRCLibImport(pendingLRCLibResult, 'word');
    $('lrclib-import-line').onclick = () => doLRCLibImport(pendingLRCLibResult, 'line');
    $('lrclib-back-results').onclick = () => renderLRCLibResults(lastLRCLibResults);
}

function renderLRCLibResults(results) {
    lastLRCLibResults = results;
    const list = $('lrclib-results-list');
    list.innerHTML = '';
    results.forEach(r => {
        const hasSynced = !!(r.hasSyncedLyrics || r.syncedLyrics);
        const hasPlain = !!(r.hasPlainLyrics || r.plainLyrics);
        const hasWords = hasWordLevelData(r);
        const dur = r.duration ? `${Math.floor(r.duration / 60)}:${String(Math.floor(r.duration % 60)).padStart(2, '0')}` : '';
        const item = document.createElement('div');
        item.className = 'lrclib-result-item';
        item.innerHTML = `
            <div class="lrclib-result-info">
                <div class="lrclib-result-title">${escHtml(r.trackName || 'Unknown')}</div>
                <div class="lrclib-result-meta">${escHtml(r.artistName || 'Unknown Artist')}${r.albumName ? ' • ' + escHtml(r.albumName) : ''}${dur ? ' • ' + dur : ''}</div>
            </div>
            <div style="display:flex; align-items:center; gap:6px;">
                ${hasWords ? '<span class="lrclib-result-badge lrclib-badge-words" title="Word-level timings available"><i class="fas fa-microchip"></i> Words</span>' : ''}
                <span class="lrclib-result-badge ${hasSynced ? 'lrclib-badge-synced' : 'lrclib-badge-plain'}">${hasSynced ? 'Synced' : (hasPlain ? 'Plain' : 'Unavailable')}</span>
                <button class="btn btn-sm" style="padding:4px 10px; font-size: calc(11px + var(--font-offset));" data-id="${r.id}">Load</button>
            </div>
        `;
        item.querySelector('button').onclick = e => onLoadClick(r, e);
        item.onclick = e => onLoadClick(r, e);
        list.appendChild(item);
    });
}

function escHtml(s) {
    const d = document.createElement('div');
    d.textContent = s;
    return d.innerHTML;
}

async function doLRCLibImport(result, mode) {
    result = await fetchLRCLibRecord(result);
    if (!result) return;

    let content, fmt, filename;
    const artist = result.artistName || 'Unknown Artist';
    const track = result.trackName || 'Unknown Track';

    if (mode === 'word' && result.lyricsfile) {
        content = result.lyricsfile;
        fmt = 'lyricsfile';
        filename = `${artist} - ${track}.lyricsfile`;
    } else {
        content = result.syncedLyrics || result.plainLyrics;
        if (!content) {
            function showToast(msg) {
                const el = document.createElement('div');
                el.textContent = msg;
                el.className = 'aria-toast';
                document.body.appendChild(el);
                setTimeout(() => el.remove(), 2500);
            }
            showToast('This track has no lyrics available.');
            return;
        }
        fmt = result.syncedLyrics ? 'lrc' : 'txt';
        filename = `${artist} - ${track}.${fmt === 'lrc' ? 'lrc' : 'txt'}`;
    }

    const syntheticFile = new File([content], filename, { type: 'text/plain' });
    processImportedContent(content, fmt, syntheticFile);
    hideLRCLibModal();
}

$('lrclib-search').onclick = searchLRCLib;
$('lrclib-browse').onclick = () => {
    hideLRCLibModal();
    $('input-lyrics').click();
};
$('lrclib-cancel').onclick = hideLRCLibModal;
$('lrclib-close-top').onclick = hideLRCLibModal;

['lrclib-track', 'lrclib-artist', 'lrclib-album'].forEach(id => {
    $(id).onkeydown = e => {
        if (e.key === 'Enter') searchLRCLib();
    };
});

// ── Paste Lyrics ──
$('lrclib-load-paste').onclick = () => {
    const content = $('lrclib-paste').value.trim();
    if (!content) return;
    // Auto-detect format
    let fmt = 'txt';
    if (content.match(/^\[\d{2}:\d{2}[\.:]\d{2,3}\]/m)) fmt = 'lrc';
    else if (content.includes('WEBVTT') || (content.includes('-->') && content.match(/^WEBVTT/m))) fmt = 'vtt';
    else if (content.includes('-->') && content.match(/^\d+$/m)) fmt = 'srt';
    const file = new File([content], 'pasted-lyrics.' + fmt, { type: 'text/plain' });
    processImportedContent(content, fmt, file);
    $('lrclib-paste').value = '';
    hideLRCLibModal();
};

export async function searchLRCLibApi(track, artist) {
    if (!track) return null;
    const q = [track, artist].filter(Boolean).join(' ');
    try {
        const raw = bridge.searchLRCLib(q);
        const resultsStr = (raw && typeof raw.then === 'function') ? await raw : raw;
        const results = JSON.parse(resultsStr || '[]');
        if (!results || !results.length) return null;
        // Prefer exact match
        const exact = results.find(r =>
            r.trackName && r.trackName.toLowerCase() === track.toLowerCase() &&
            (!artist || (r.artistName && r.artistName.toLowerCase() === artist.toLowerCase()))
        );
        return await fetchLRCLibRecord(exact || results[0]);
    } catch (_) {
        return null;
    }
}

export {
    handleLyricsFile,
    pendingSegments,
    pendingFormat,
    pendingFile,
    showImportSegmentsModal,
    applyImportSegment,
    processImportedContent,
    LRCLIB_API,
    prefillLRCLibFields,
    showLRCLibModal,
    hideLRCLibModal,
    searchLRCLib,
    lastLRCLibResults,
    pendingLRCLibResult,
    onLoadClick,
    hasWordLevelData,
    showWordLevelChoice,
    renderLRCLibResults,
    escHtml,
    doLRCLibImport
};
