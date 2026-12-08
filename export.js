// ── Export & Format Selector ──
import { $ } from './db.js';
import { exportAs, downloadFile } from './parser.js';
import { S, saveSession, markClean } from './state.js';
import { getState as getPlayerState } from './src/player-store.js';
import { saveFileToPath, setLastSource, findLyricsForAudioAsync, saveLyricsTranslation, clearLyricsTranslation } from './bridge.js';
import * as config from './config.js';
import { checkOverlaps, showOverlapWarning } from './tools.js';

function showToast(msg) {
    const el = document.createElement('div');
    el.textContent = msg;
    el.className = 'aria-toast';
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2500);
}

// File extension for each export/save format
const EXT_MAP = {lrc:'lrc',lrc_enhanced:'lrc',srt:'srt',vtt:'vtt',vtt_karaoke:'vtt',ttml:'ttml',ttml_karaoke:'ttml',srv1:'srv1',srv2:'srv2',srv3:'srv3',srv3_karaoke:'srv3',json:'json',json3:'json',lyricsfile:'lyricsfile',txt:'txt',audacity:'txt',audacity_karaoke:'txt'};

// Word-timing variants map back to their base format (used to remember the
// user's chosen working format after an export)
const BASE_FORMAT_MAP = { 'lrc_enhanced':'lrc', 'ttml_karaoke':'ttml', 'vtt_karaoke':'vtt', 'srv3_karaoke':'srv3', 'audacity_karaoke':'audacity', 'json3':'json' };

// Base format -> word-timing variant (used when per-word timing is on)
const ENHANCED_MAP = { lrc:'lrc_enhanced', ttml:'ttml_karaoke', vtt:'vtt_karaoke', srv3:'srv3_karaoke', audacity:'audacity_karaoke', json:'json3', json3:'json3' };
// Base format -> plain variant (used when per-word timing is off)
const PLAIN_MAP = { lrc:'lrc', ttml:'ttml', vtt:'vtt', srt:'srt', srv1:'srv1', srv2:'srv2', srv3:'srv3', json:'json', json3:'json3', audacity:'audacity', lyricsfile:'lyricsfile', txt:'txt' };

function lyricsMetadata(durationMs) {
  const track = getPlayerState().track || {};
  return {
    title: track.title || S.audioFilename || S.lyricsFilename || '',
    artist: track.artist || '',
    album: track.album || '',
    durationMs: durationMs || track.durationMs || 0,
  };
}

window.addEventListener('unhandledrejection', (e) => console.error('[aria-player] unhandled rejection', e.reason, e.reason?.stack));

// Background vocals are only representable in TTML. When the current lyrics
// contain bg words (and the bg editing toggle is on), Save/Export force TTML
// and the format selector is reduced to TTML — no warning modal.
function hasBackgroundVocals() {
    try {
        if (!config.get('bg_vocals_enabled', true)) return false;
        return (S.lines || []).some(l =>
            (l.words || []).some(w => w.role === 'x-bg') || l.role === 'x-bg');
    } catch (_) {
        return false;
    }
}

function updateBgWarning() {
    const el = $('format-bg-warning');
    if (!el) return;
    el.style.display = hasBackgroundVocals() ? 'inline-flex' : 'none';
}

// ── Format Selector ──
// The toolbar selector lists BASE formats only. Whether Save/Export produce the
// word-timing (enhanced) variant is decided by the per-word-timing toggle.
const FORMAT_GROUPS = [
    { group: 'Lyrics', items: [['lrc', 'LRC'], ['ttml', 'TTML']] },
    { group: 'Other Formats', items: [
        ['json', 'JSON'], ['audacity', 'Audacity Labels'],
        ['lyricsfile', 'LRCLIB (.lyricsfile)'], ['txt', 'Plain Text'],
    ] },
];

// SRT/VTT/SRV are import-only: they are video-subtitle formats, not something
// a music library needs to export. They still parse fine; an imported/legacy
// subtitle defaults to enhanced LRC for Save/Quick Export.
function normalizeBaseFormat(base) {
    return ['srv1', 'srv2', 'srv3', 'srv3_karaoke',
            'srt', 'vtt', 'vtt_karaoke'].includes(base) ? 'lrc' : base;
}

function setSelectorFormat(base) {
    updateBgWarning();
    if (hasBackgroundVocals()) base = 'ttml';
    base = normalizeBaseFormat(base || 'lrc');
    S.lastImportFormat = base;
    const sel = $('format-selector');
    if (sel && FORMAT_GROUPS.some(g => g.items.some(([v]) => v === base))) {
        sel.value = base;
    }
    if (hasBackgroundVocals() && sel &&
        (sel.options.length !== 1 || sel.options[0].value !== 'ttml')) {
        buildFormatSelector();
    }
    saveSession();
}

function buildFormatSelector() {
    const sel = $('format-selector');
    if (!sel) return;
    updateBgWarning();
    if (hasBackgroundVocals()) {
        sel.innerHTML = '<option value="ttml">TTML</option>';
        sel.value = 'ttml';
        S.lastImportFormat = 'ttml';
        sel.onchange = () => setSelectorFormat(sel.value);
        return;
    }
    sel.innerHTML = FORMAT_GROUPS.map(g =>
        `<optgroup label="${g.group}">` + g.items.map(([v, label]) => `<option value="${v}">${label}</option>`).join('') + '</optgroup>'
    ).join('');
    sel.value = normalizeBaseFormat(S.lastImportFormat || 'lrc');
    sel.onchange = () => {
        setSelectorFormat(sel.value);
    };
}

// Reflect S.lastImportFormat into the selector (used when a file loads /
// session restores).
export function syncFormatSelector() {
    buildFormatSelector();
}

function resolveConcreteFormat(base) {
    const b = base || 'lrc';
    const perWord = config.get('per_word_timing', true);
    return perWord ? (ENHANCED_MAP[b] || b) : (PLAIN_MAP[b] || b);
}

// ── Export ──
export function performExport(f, isQuick = false) {
  try {
  if(!f || !S.lines.length) return;

  const overlaps = checkOverlaps();
  if (overlaps.length > 0) {
    showOverlapWarning(overlaps, () => doExport(f, isQuick));
    return;
  }
  doExport(f, isQuick);
  } catch(e) { console.error('[aria-player] export error', e, e.stack); }
}

function doExport(f, isQuick) {
  try {
  f = normalizeBaseFormat(f);
  const bg = hasBackgroundVocals();
  // Prioritize word-level (karaoke) formats for Quick Export; bg always TTML.
  let targetFormat = bg ? resolveConcreteFormat('ttml') : f;
  if (!bg && isQuick) {
    if (f === 'lrc') targetFormat = 'lrc_enhanced';
    else if (f === 'vtt') targetFormat = 'vtt_karaoke';
    else if (f === 'ttml') targetFormat = 'ttml_karaoke';
    else if (['srv1', 'srv2', 'srv3'].includes(f)) targetFormat = 'srv3_karaoke';
    else if (f === 'json') targetFormat = 'json3';
    else if (f === 'txt') targetFormat = 'ttml_karaoke';
  }

  const exportLines = S.lines.map(l => ({ startMs: l.startMs, endMs: l.endMs, text: l.text, words: l.words }));
  finishExport(exportLines, targetFormat, isQuick);
  } catch(e) { console.error('[aria-player] doExport error', e, e.stack); }
}

function finishExport(exportLines, targetFormat, isQuick) {
  try {
  // Remember the format the user chose so Save follows it next time.
  setSelectorFormat(BASE_FORMAT_MAP[targetFormat] || targetFormat);
  // The work is now exported - no unsaved-work prompt on the next visit.
  markClean();
  const autoEmpty = false;
  const ext = EXT_MAP[targetFormat] || 'txt';
  
  const stripExt = value => String(value || '').replace(/\.[^/.]+$/, '');
  const finalBaseName = stripExt(S.audioFullname || S.audioFilename)
      || stripExt(S.originalFilename)
      || stripExt(S.lyricsFilename)
      || 'lyrics';

  let name = `${finalBaseName}.${ext}`;
  if (targetFormat === 'audacity') {
      name = `${finalBaseName} - Audacity Label.txt`;
  } else if (targetFormat === 'audacity_karaoke') {
      name = `${finalBaseName} - Audacity Label (Words).txt`;
  }
  const dur = getPlayerState().track?.durationMs || 0;
  downloadFile(exportAs(exportLines, targetFormat, dur, { autoEmptyLines: autoEmpty, metadata: lyricsMetadata(dur) }), name);
  } catch(e) { console.error('[aria-player] finishExport error', e, e.stack); }
}


// ── Save alongside audio file ──
export function saveToAudioDir() {
    if (!S.lines.length) {
        showToast("Nothing to save yet");
        return;
    }
    const overlaps = checkOverlaps();
    if (overlaps.length > 0) {
        showOverlapWarning(overlaps, () => continueSave());
        return;
    }
    continueSave();
}

function inferFormatFromPath(path) {
    if (!path) return '';
    const ext = path.split('.').pop().toLowerCase();
    const map = { lrc:'lrc', srt:'srt', vtt:'vtt', ttml:'ttml', xml:'ttml', json:'json', txt:'txt', lyricsfile:'lyricsfile', srv1:'srv1', srv2:'srv2', srv3:'srv3' };
    return map[ext] || '';
}

async function continueSave() {
    const audioPath = getPlayerState().track?.path;
    if (!audioPath) {
        showToast("Load an audio file first to save lyrics alongside it");
        return;
    }
    // Find an existing sidecar lyrics file ('' if none)
    let existingPath = '';
    try {
        existingPath = (await findLyricsForAudioAsync(audioPath)) || '';
    } catch(e) { existingPath = ''; }

    const baseFormat = normalizeBaseFormat(
        S.lastImportFormat || inferFormatFromPath(existingPath) || 'lrc');
    const format = hasBackgroundVocals()
        ? resolveConcreteFormat('ttml')
        : resolveConcreteFormat(baseFormat);

    await doSaveToAudioDir(format, existingPath);
}

async function doSaveToAudioDir(format, existingPath) {
    const audioPath = getPlayerState().track?.path;
    if (!audioPath) {
        showToast("Load an audio file first to save lyrics alongside it");
        return;
    }
    // Remember the saved format so later saves follow it.
    setSelectorFormat(BASE_FORMAT_MAP[format] || format);
    const dur = getPlayerState().track?.durationMs || 0;
    const metadata = lyricsMetadata(dur);
    const content = exportAs(
        S.lines.map(l => ({ startMs: l.startMs, endMs: l.endMs, text: l.text, words: l.words })),
        format, dur, { autoEmptyLines: false, metadata }
    );
    const dir = audioPath.substring(0, audioPath.lastIndexOf('/'));
    // Derive the base name from the audio filename (fall back to the audio
    // path's basename if the editor hasn't recorded one).
    const audioBase = audioPath.split('/').pop() || '';
    const audioNameNoExt = audioBase.includes('.') ? audioBase.substring(0, audioBase.lastIndexOf('.')) : audioBase;
    const baseName = S.audioFullname || audioNameNoExt || S.audioFilename || 'lyrics';
    const baseNoExt = baseName.includes('.') ? baseName.substring(0, baseName.lastIndexOf('.')) : baseName;
    const outPath = dir + '/' + baseNoExt + '.' + (EXT_MAP[format] || 'lrc');

    // Saving to a different format keeps the old sidecar file intact, so both
    // are available to pick from in the lyrics-panel source dropdown.

    // Write the file first; only mark the work as saved once the write succeeds.
    const ok = saveFileToPath(outPath, content);
    if (!ok) {
        showToast("Save failed, try again or try manual export if this continues");
        return;
    }
    saveSession();
    // Saved to disk - no unsaved-work prompt on the next visit.
    markClean();
    showToast("Saved to " + outPath);

    // The sidecar is the local source of truth; remember it for the next load.
    const songId = getPlayerState().track?.id;
    if (songId) {
        await setLastSource(songId, 'file:' + outPath);
    }
    // Save line translations (DB cache + sidecar). Lines with the translation
    // toggle off are excluded (their cached translation is cleared).
    if (songId) {
        const translations = S.lines.map(l => (l.translationEnabled ? (l.translation || '') : ''));
        const transContent = translations.join('\n');
        const audioPath = getPlayerState().track?.path || '';
        const sidecarPath = dir + '/' + baseNoExt + '-trans.' + (EXT_MAP[format] || 'lrc');
        if (translations.some(t => t.trim())) {
            const cues = S.lines.map((l, i) => ({
                startMs: l.startMs || 0,
                endMs: l.endMs || l.startMs || 0,
                text: translations[i],
            }));
            let formatContent = '';
            try { formatContent = exportAs(cues, format, dur, { autoEmptyLines: false, metadata: lyricsMetadata(dur) }); } catch (e) {}
            saveLyricsTranslation(songId, transContent, sidecarPath, formatContent);
        } else {
            clearLyricsTranslation(songId, audioPath, () => {});
        }
    }
}

buildFormatSelector();
$('btn-save').onclick = saveToAudioDir;
$('btn-export').onclick = () => {
    try {
        performExport(resolveConcreteFormat(S.lastImportFormat || 'lrc'), false);
    } catch(e) { console.error('[aria-player] export button error', e, e.stack); }
};
