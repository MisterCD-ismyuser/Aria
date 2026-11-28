import { $, clearDB } from '../../db.js';
import { S, pushHistory, loadSession } from '../../state.js';
import { handleLyricsFile, hideLRCLibModal } from '../../import-export.js';
import { centerActiveLine } from '../../editing.js';
import { renderTimeline, insertBlankLine, handleAudioFile } from '../../script.js';
import { closeOnOutsideClick } from './modal-helpers.js';
import * as playerService from '../../src/player/service.ts';
import * as bridge from '../../bridge.js';

// ── Search ──
const timelineContainer = () => $('timeline-container');
if ($('search-input')) $('search-input').oninput = e => {
    const q = e.target.value.toLowerCase();
    $('search-clear').style.display = q ? 'block' : 'none';
    if (q) timelineContainer().classList.add('searching');
    else timelineContainer().classList.remove('searching');

    document.querySelectorAll('.timeline-track').forEach(t => { t.style.display = ''; });
    if (!q) return;
    S.lines.forEach(l => {
        const el = $(`tc-${l.id}`);
        if (el) {
            const text = (l.text || "").toLowerCase();
            const wordMatch = l.words ? l.words.some(w => (w.text || "").toLowerCase().includes(q)) : false;
            if (!text.includes(q) && !wordMatch) el.style.display = 'none';
        }
    });
};

if ($('search-clear')) $('search-clear').onclick = () => {
    $('search-input').value = '';
    $('search-clear').style.display = 'none';
    timelineContainer().classList.remove('searching');
    document.querySelectorAll('.timeline-track').forEach(t => { t.style.display = ''; });
    $('search-input').focus();
};

// ── File Operations ──
if ($('btn-remove-audio')) $('btn-remove-audio').onclick = (e) => {
    e.stopPropagation();
    playerService.stop();
    if (bridge.isReady()) bridge.stop();
    S.audioFilename = "";
    S.audioFullname = "";
    S.originalFilename = S.lyricsFilename || "lyrics";
    $('input-audio').value = "";
    pushHistory();
};

if ($('btn-remove-lyrics')) $('btn-remove-lyrics').onclick = (e) => {
    e.stopPropagation();
    S.lines = [];
    S.lyricsFilename = "";
    S.lyricsFullname = "";
    S.originalFilename = S.audioFilename || "lyrics";
    $('input-lyrics').value = "";
    pushHistory();
    renderTimeline();
};

if ($('btn-add-line-header')) $('btn-add-line-header').onclick = () => {
    insertBlankLine(S.lines.length);
};

if ($('btn-clear-all-header')) $('btn-clear-all-header').onclick = () => {
    $('clear-all-modal').style.display = 'flex';
};

if ($('btn-reset-session-header')) $('btn-reset-session-header').onclick = () => {
    $('reset-session-modal').style.display = 'flex';
};

if ($('btn-delete-selected')) $('btn-delete-selected').onclick = () => {
    const checks = document.querySelectorAll('.line-checkbox:checked');
    if (!checks.length) return;
    $('delete-selected-msg').textContent = `Are you sure you want to delete ${checks.length} selected lines?`;
    $('delete-selected-modal').style.display = 'flex';
};

// ── Confirmation Modal Handlers ──

// Clear All
const clearAll = () => { S.lines = []; pushHistory(); renderTimeline(); };
$('clear-all-confirm').onclick = () => { $('clear-all-modal').style.display = 'none'; clearAll(); };
$('clear-all-cancel').onclick = () => $('clear-all-modal').style.display = 'none';
$('clear-all-close').onclick = () => $('clear-all-modal').style.display = 'none';
closeOnOutsideClick($('clear-all-modal'), () => $('clear-all-modal').style.display = 'none');

// Delete Selected
const deleteSelected = () => {
    const checks = document.querySelectorAll('.line-checkbox:checked');
    const selectedIds = Array.from(checks).map(c => Number(c.dataset.id));
    S.lines = S.lines.filter(l => !selectedIds.includes(l.id));
    pushHistory();
    renderTimeline();
};
$('delete-selected-confirm').onclick = () => { $('delete-selected-modal').style.display = 'none'; deleteSelected(); };
$('delete-selected-cancel').onclick = () => $('delete-selected-modal').style.display = 'none';
$('delete-selected-close').onclick = () => $('delete-selected-modal').style.display = 'none';
closeOnOutsideClick($('delete-selected-modal'), () => $('delete-selected-modal').style.display = 'none');

// Reset Session
const resetSession = () => {
    bridge.saveEditorSession(null);
    bridge.saveEditorHistory(null);
    S.baselineHistIdx = S.histIdx;
    S.dirty = false;
    bridge.setEditorDirty(false);
    S.lines = [];
    S.audioFilename = '';
    S.audioFullname = '';
    S.originalFilename = 'lyrics';
    S.audioBuffer = null;
    if (S.waveformCache && typeof S.waveformCache.clear === 'function') S.waveformCache.clear();
    window._nativeAudioPath = '';
    renderTimeline();
    if (window._previousTrack) {
        const prev = window._previousTrack;
        window._previousTrack = null;
        playerService.loadTrack(prev.path, false, true);
    }
    document.dispatchEvent(new CustomEvent('lyrics-data-changed'));
    document.dispatchEvent(new CustomEvent('lyrics-reload'));
};
$('reset-session-confirm').onclick = () => { $('reset-session-modal').style.display = 'none'; resetSession(); };
$('reset-session-cancel').onclick = () => $('reset-session-modal').style.display = 'none';
$('reset-session-close').onclick = () => $('reset-session-modal').style.display = 'none';
closeOnOutsideClick($('reset-session-modal'), () => $('reset-session-modal').style.display = 'none');

// ── Resume Unsaved Work ──
// Only ever shown once per app session: on the first visit to the editor page
// (no ?song= param) after a fresh start, when a dirty session from a previous
// run exists. Within the same session the editor state is still in S.lines,
// so a re-entry (e.g. Cancel on the close guard) must not re-prompt.
let _resumePromptHandled = false;

export async function promptEditorResumeIfNeeded() {
    if (_resumePromptHandled) return;
    if (!bridge.isReady()) {
        // On a cold start into #/editor the bridge may not be up yet; retry
        // once it is so a crash-recovery prompt still shows. Only show it if
        // the user is still on the editor page (they may have navigated away).
        document.addEventListener('bridge-ready', () => {
            if (window.location.hash.startsWith('#/editor')) {
                promptEditorResumeIfNeeded();
            }
        }, { once: true });
        return;
    }
    _resumePromptHandled = true;
    const session = await bridge.getEditorSession();
    if (!session || !session.dirty) return;
    $('resume-session-modal').style.display = 'flex';
}

async function doResumeSession() {
    $('resume-session-modal').style.display = 'none';
    const snap = await loadSession();
    if (!snap) return;
    import('../../export.js').then(m => m.syncFormatSelector()).catch(() => {});
    // Keep the overlay in sync with the resumed editor content.
    document.dispatchEvent(new CustomEvent('lyrics-data-changed'));
    // Resume the audio if the session recorded a full path.
    const audioPath = snap.audioPath || '';
    if (audioPath) {
        playerService.loadTrack(audioPath, false, true);
        window._nativeAudioPath = audioPath;
        const fetchUrl = '/local' + audioPath.split('/').map(s => encodeURIComponent(s)).join('/');
        fetch(fetchUrl).then(r => r.arrayBuffer()).then(buf => {
            import('../../init.js').then(m => m.decodeAudioForWaveform(buf));
        }).catch(() => {});
    }
}

function doDiscardSession() {
    $('resume-session-modal').style.display = 'none';
    bridge.saveEditorSession(null);
    bridge.saveEditorHistory(null);
    S.lines = [];
    S.audioFilename = '';
    S.lyricsFilename = '';
    S.audioFullname = '';
    S.lyricsFullname = '';
    S.originalFilename = 'lyrics';
    S.baselineHistIdx = S.histIdx;
    S.dirty = false;
    bridge.setEditorDirty(false);
    if (S.waveformCache && typeof S.waveformCache.clear === 'function') S.waveformCache.clear();
    renderTimeline();
    document.dispatchEvent(new CustomEvent('lyrics-data-changed'));
}

if ($('resume-session-resume')) $('resume-session-resume').onclick = doResumeSession;
if ($('resume-session-discard')) $('resume-session-discard').onclick = doDiscardSession;
if ($('resume-session-close')) $('resume-session-close').onclick = () => $('resume-session-modal').style.display = 'none';
// No close-on-outside-click: the user must explicitly Resume, Discard, or use
// the X so an accidental click can't dismiss the unsaved-work prompt.

window.addEventListener('click', (e) => {
    if (e.target === $('jump-word-modal')) $('jump-word-modal').style.display = 'none';
});

closeOnOutsideClick($('lrclib-modal'), hideLRCLibModal);

// ── Replace File Modal ──
$('replace-file-confirm').onclick = () => {
    const modal = $('replace-file-modal');
    if (modal.onconfirm) modal.onconfirm();
    modal.style.display = 'none';
};
$('replace-file-cancel').onclick = () => $('replace-file-modal').style.display = 'none';
$('replace-file-close').onclick = () => $('replace-file-modal').style.display = 'none';
closeOnOutsideClick($('replace-file-modal'), () => $('replace-file-modal').style.display = 'none');

function showToast(msg) {
    const el = document.createElement('div');
    el.textContent = msg;
    el.className = 'aria-toast';
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2500);
}

// ── Drag & Drop ──
document.addEventListener('dragover', e => {
    e.preventDefault();
    if (!S.lines.length) timelineContainer().classList.add('drag-over');
});
document.addEventListener('dragleave', e => {
    timelineContainer().classList.remove('drag-over');
});
document.addEventListener('drop', e => {
    e.preventDefault();
    timelineContainer().classList.remove('drag-over');
    const files = Array.from(e.dataTransfer.files);
    if (!files.length) return;

    let audioToLoad = null, audioCount = 0;
    let lyricsToLoad = null, lyricsCount = 0;

    const audioExts = ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'webm', 'mp4'];
    const lyricsExts = ['lrc', 'srt', 'vtt', 'txt', 'json', 'xml', 'ttml', 'lyricsfile', 'srv1', 'srv2', 'srv3'];

    for (const f of files) {
        const ext = f.name.split('.').pop().toLowerCase();
        if (f.type.startsWith('audio/') || f.type.startsWith('video/') || audioExts.includes(ext)) {
            audioCount++; audioToLoad = f;
        } else if (lyricsExts.includes(ext)) {
            lyricsCount++; lyricsToLoad = f;
        }
    }

    if (audioCount > 1 || lyricsCount > 1) {
        showToast("Please drop only 1 audio and/or 1 lyrics file at a time.");
        return;
    }

    if (audioToLoad) {
        if (S.audioFullname) {
            $('replace-file-modal-msg').textContent = `Replace audio file "${S.audioFullname}"?`;
            $('replace-file-modal').onconfirm = () => { handleAudioFile(audioToLoad); };
            $('replace-file-modal').style.display = 'flex';
        } else {
            handleAudioFile(audioToLoad);
        }
    }

    if (lyricsToLoad) {
        if (S.lyricsFullname) {
            $('replace-file-modal-msg').textContent = `Replace lyrics file "${S.lyricsFullname}"?`;
            $('replace-file-modal').onconfirm = () => { handleLyricsFile(lyricsToLoad); };
            $('replace-file-modal').style.display = 'flex';
        } else {
            handleLyricsFile(lyricsToLoad);
        }
    }
});
