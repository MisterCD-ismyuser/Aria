import { S } from '../../state.js';
import { getState as getPlayerState } from '../player-store.js';
import * as bridge from '../../bridge.js';
import { fetchTextOrGzip, parseContent } from '../../parser.js';
import { escHtml, localUrl } from './shared.js';
import { applyScrollbar } from './scrollbar.js';
import { closeOnOutsideClick } from './modal-helpers.js';

function byId<T extends HTMLElement>(id: string): T | null {
    return document.getElementById(id) as T | null;
}

function isDemo(): boolean {
    const w = window as any;
    return !!(w.__ARIA_DEMO_ACTIVE__ || w.__ARIA_DEMO_AUDIO__);
}

const uploadButton = byId<HTMLButtonElement>('btn-lrclib-upload');
const uploadModal = byId<HTMLElement>('lrclib-upload-modal');

if (isDemo()) {
    if (uploadButton) uploadButton.style.display = 'none';
} else if (uploadButton && uploadModal) {
    setupUpload();
}

function setupUpload(): void {
    const modal = uploadModal!;
    const button = uploadButton!;
    const closeButton = byId<HTMLButtonElement>('lrclib-upload-close');
    const cancelButton = byId<HTMLButtonElement>('lrclib-upload-cancel');
    const publishButton = byId<HTMLButtonElement>('lrclib-upload-publish');
    const body = byId<HTMLElement>('lrclib-upload-body');
    const blocker = byId<HTMLElement>('lrclib-upload-blocker');
    const fileRow = byId<HTMLElement>('lrclib-upload-file-row');
    const fileSelect = byId<HTMLSelectElement>('lrclib-upload-file');
    const fileMeta = byId<HTMLElement>('lrclib-upload-file-meta');
    const titleInput = byId<HTMLInputElement>('lrclib-upload-title');
    const artistInput = byId<HTMLInputElement>('lrclib-upload-artist');
    const albumInput = byId<HTMLInputElement>('lrclib-upload-album');
    const durationInput = byId<HTMLInputElement>('lrclib-upload-duration');
    const existingBox = byId<HTMLElement>('lrclib-upload-existing');
    const existingText = byId<HTMLElement>('lrclib-upload-existing-text');
    const existingConfirm = byId<HTMLInputElement>('lrclib-upload-existing-confirm');
    const preview = byId<HTMLElement>('lrclib-upload-preview');
    const statusEl = byId<HTMLElement>('lrclib-upload-status');

    if (!closeButton || !cancelButton || !publishButton || !body || !blocker ||
        !fileRow || !fileSelect || !fileMeta || !titleInput || !artistInput ||
        !albumInput || !durationInput || !existingBox || !existingText ||
        !existingConfirm || !preview || !statusEl) {
        return;
    }

    let scrollbarsReady = false;
    let busy = false;
    let published = false;
    let prereqBlocker = '';
    let fileBlocker = '';
    let sidecarReady = false;
    let currentContent = '';
    let currentFormat: 'lrc' | 'lyricsfile' | '' = '';
    let currentPath = '';
    let existingMatches: any[] = [];
    let checking = false;
    let searchTimer: number | null = null;
    let searchToken = 0;

    const setStatus = (message: string, kind: 'info' | 'error' | 'success' = 'info'): void => {
        statusEl.textContent = message;
        statusEl.style.display = message ? 'block' : 'none';
        statusEl.style.color = kind === 'error' ? '#e74c3c' : kind === 'success' ? 'var(--accent)' : 'var(--text-muted)';
    };

    const metadataValues = () => ({
        title: titleInput.value.trim(),
        artist: artistInput.value.trim(),
        album: albumInput.value.trim(),
        duration: Number(durationInput.value),
    });

    const metadataValid = (): boolean => {
        const values = metadataValues();
        return !!values.title && !!values.artist && !!values.album
            && Number.isFinite(values.duration) && values.duration >= 1 && values.duration <= 3600;
    };

    const updatePublish = (): void => {
        const valid = metadataValid();
        const existingOk = existingMatches.length === 0 || existingConfirm.checked;
        const message = prereqBlocker || fileBlocker
            || (!valid ? 'Fill in title, artist, album, and a duration from 1 to 3600 seconds.' : '');
        blocker.textContent = message;
        blocker.style.display = message ? 'block' : 'none';
        publishButton.disabled = published || busy || !!prereqBlocker || !!fileBlocker || !sidecarReady
            || !valid || checking || !existingOk;
    };

    const hasBackgroundVocals = (): boolean => {
        try {
            return (S.lines || []).some(line =>
                line.role === 'x-bg' || (line.words || []).some(word => word.role === 'x-bg'));
        } catch (_) {
            return false;
        }
    };

    const durationFromContent = (content: string): number => {
        const msMatch = content.match(/duration_ms:\s*(\d+)/);
        if (msMatch) return Math.round(Number(msMatch[1]) / 1000);
        const lrcMatch = content.match(/\[length:(\d+):(\d{2})(?:[.:](\d{1,3}))?\]/);
        if (lrcMatch) {
            const fraction = lrcMatch[3] ? Number(lrcMatch[3].padEnd(3, '0')) / 1000 : 0;
            return Math.round(Number(lrcMatch[1]) * 60 + Number(lrcMatch[2]) + fraction);
        }
        return 0;
    };

    const fillMetadata = (): void => {
        const track = getPlayerState().track || {};
        titleInput.value = track.title || S.audioFilename || '';
        artistInput.value = track.artist || '';
        albumInput.value = track.album || '';
        durationInput.value = track.durationMs ? String(Math.round(track.durationMs / 1000)) : '';
    };

    const resetExisting = (): void => {
        existingMatches = [];
        existingBox.style.display = 'none';
        existingConfirm.checked = false;
    };

    const showExisting = (matches: any[]): void => {
        existingMatches = matches;
        existingConfirm.checked = false;
        const rows = matches.slice(0, 4).map(record => {
            const duration = Number(record.duration);
            const durationText = Number.isFinite(duration) && duration > 0
                ? ` (${Math.floor(duration / 60)}:${String(Math.floor(duration % 60)).padStart(2, '0')})`
                : '';
            const id = Number(record.id);
            const link = id ? ` <a href="https://lrclib.net/lyrics/${id}" target="_blank" rel="noopener" style="color:var(--accent);">view</a>` : '';
            return `<div>${escHtml(record.trackName || 'Unknown')} - ${escHtml(record.artistName || 'Unknown Artist')}${durationText}${link}</div>`;
        });
        if (matches.length > 4) rows.push(`<div>and ${matches.length - 4} more</div>`);
        existingText.innerHTML = `LRCLIB already has lyrics for this track:<div style="margin:6px 0;">${rows.join('')}</div>Publishing will add a new revision. Previous revisions are kept.`;
        existingBox.style.display = 'block';
    };

    const scheduleExistingCheck = (): void => {
        if (searchTimer !== null) {
            window.clearTimeout(searchTimer);
            searchTimer = null;
        }
        const values = metadataValues();
        if (!values.title || !values.artist) {
            checking = false;
            resetExisting();
            updatePublish();
            return;
        }
        checking = true;
        resetExisting();
        updatePublish();
        searchTimer = window.setTimeout(() => {
            searchTimer = null;
            void runExistingCheck(values.title, values.artist, values.duration);
        }, 450);
    };

    const runExistingCheck = async (title: string, artist: string, duration: number): Promise<void> => {
        const token = ++searchToken;
        let results: any[] = [];
        try {
            const raw = await bridge.searchLRCLib(`${title} ${artist}`.trim());
            results = JSON.parse(raw || '[]');
        } catch (_) {
            if (token === searchToken) {
                checking = false;
                resetExisting();
                setStatus('Could not check LRCLIB for existing lyrics.', 'info');
                updatePublish();
            }
            return;
        }
        if (token !== searchToken) return;
        checking = false;
        const titleLower = title.toLowerCase();
        const artistLower = artist.toLowerCase();
        const matches = Array.isArray(results) ? results.filter(record => {
            const recordTitle = String(record?.trackName || record?.name || '').toLowerCase();
            const recordArtist = String(record?.artistName || '').toLowerCase();
            const recordDuration = Number(record?.duration);
            if (recordTitle !== titleLower || recordArtist !== artistLower) return false;
            if (Number.isFinite(recordDuration) && recordDuration > 0 && Number.isFinite(duration) && duration > 0) {
                return Math.abs(recordDuration - duration) <= 2;
            }
            return true;
        }) : [];
        if (matches.length) {
            showExisting(matches);
        } else {
            resetExisting();
        }
        updatePublish();
    };

    const loadSidecar = async (): Promise<void> => {
        fileBlocker = '';
        sidecarReady = false;
        currentContent = '';
        currentFormat = '';
        currentPath = '';
        preview.textContent = '';
        fileMeta.textContent = '';
        const path = fileSelect.value;
        if (!path) {
            fileBlocker = 'Choose a saved lyrics file.';
            updatePublish();
            return;
        }
        const format: 'lrc' | 'lyricsfile' | '' = path.toLowerCase().endsWith('.lyricsfile')
            ? 'lyricsfile'
            : path.toLowerCase().endsWith('.lrc') ? 'lrc' : '';
        if (!format) {
            fileBlocker = 'LRCLIB only accepts LRC or LRCLIB (.lyricsfile).';
            updatePublish();
            return;
        }
        let content = '';
        try {
            content = await fetchTextOrGzip(localUrl(path));
        } catch (_) {
            fileBlocker = 'Could not read the saved lyrics file.';
            updatePublish();
            return;
        }
        if (!content.trim()) {
            fileBlocker = 'The saved lyrics file is empty.';
            updatePublish();
            return;
        }
        let cues: any[] = [];
        if (format === 'lrc') {
            if (/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/.test(content)) {
                fileBlocker = 'This saved LRC contains word-level timings. Save as LRCLIB (.lyricsfile) for word-level upload, or disable per-word timing and save plain LRC.';
                updatePublish();
                return;
            }
            cues = parseContent(content, 'lrc');
            if (!cues.length) {
                fileBlocker = 'The saved LRC has no timed lines.';
                updatePublish();
                return;
            }
        } else {
            cues = parseContent(content, 'lyricsfile');
            if (!cues.length) {
                fileBlocker = 'The saved .lyricsfile has no timed lines.';
                updatePublish();
                return;
            }
        }
        currentContent = content;
        currentFormat = format;
        currentPath = path;
        sidecarReady = true;
        preview.textContent = content;
        fileMeta.textContent = `${path.split(/[\\/]/).pop()} • ${cues.length} line${cues.length === 1 ? '' : 's'}`;
        if (!durationInput.value.trim()) {
            const seconds = durationFromContent(content);
            if (seconds) durationInput.value = String(seconds);
        }
        updatePublish();
        scheduleExistingCheck();
    };

    const checkPrerequisites = async (): Promise<void> => {
        prereqBlocker = '';
        fileBlocker = '';
        sidecarReady = false;
        resetExisting();
        setStatus('', 'info');
        fillMetadata();
        fileSelect.innerHTML = '';
        fileRow.style.display = 'none';
        preview.textContent = '';
        fileMeta.textContent = '';
        updatePublish();

        const track = getPlayerState().track;
        if (!track?.path) {
            prereqBlocker = 'Load an audio file first.';
            updatePublish();
            return;
        }
        if (S.dirty) {
            prereqBlocker = 'Save the lyrics first so the upload matches the file you reviewed.';
            updatePublish();
            return;
        }
        if (hasBackgroundVocals()) {
            prereqBlocker = 'This song uses background vocals. LRCLIB LRC and Lyricsfile uploads cannot preserve the background-vocal roles. Remove them or save a version without them, verify the timings, then upload.';
            updatePublish();
            return;
        }
        if (!['lrc', 'lyricsfile'].includes(String(S.lastImportFormat || ''))) {
            prereqBlocker = 'LRCLIB only accepts LRC or LRCLIB (.lyricsfile). Change the format, save, and verify the timings after changing format before uploading.';
            updatePublish();
            return;
        }
        let files: string[] = [];
        try {
            files = await bridge.listLyricsFiles(track.path);
        } catch (_) {
            files = [];
        }
        const eligible = files.filter(path => {
            const lower = path.toLowerCase();
            return lower.endsWith('.lrc') || lower.endsWith('.lyricsfile');
        });
        if (!eligible.length) {
            prereqBlocker = 'No saved LRC or .lyricsfile was found for this audio file. Save the lyrics in LRC or LRCLIB (.lyricsfile) first.';
            updatePublish();
            return;
        }
        fileRow.style.display = 'block';
        fileSelect.innerHTML = '';
        eligible.forEach(path => {
            const option = document.createElement('option');
            option.value = path;
            option.textContent = path.split(/[\\/]/).pop() || path;
            fileSelect.appendChild(option);
        });
        const preferred = eligible.find(path => path === S.lyricsFullname)
            || eligible.find(path => path.toLowerCase().endsWith('.' + String(S.lastImportFormat || '').toLowerCase()))
            || eligible[0];
        fileSelect.value = preferred;
        await loadSidecar();
    };

    const open = (): void => {
        if (busy) return;
        published = false;
        publishButton.innerHTML = '<i class="fas fa-cloud-arrow-up"></i> Upload';
        modal.style.display = 'flex';
        if (!scrollbarsReady) {
            applyScrollbar(body, modal);
            applyScrollbar(preview, modal);
            scrollbarsReady = true;
        }
        void checkPrerequisites();
    };

    const close = (): void => {
        if (busy) return;
        modal.style.display = 'none';
    };

    const publish = async (): Promise<void> => {
        if (busy || published || publishButton.disabled) return;
        const values = metadataValues();
        if (!sidecarReady || !currentContent || !currentFormat) return;
        const payload: Record<string, any> = {
            trackName: values.title,
            artistName: values.artist,
            albumName: values.album,
            duration: values.duration,
        };
        if (currentFormat === 'lyricsfile') {
            payload.lyricsfile = currentContent;
        } else {
            const cues = parseContent(currentContent, 'lrc');
            payload.syncedLyrics = currentContent;
            payload.plainLyrics = cues.map(cue => cue.text).filter(Boolean).join('\n');
        }
        busy = true;
        publishButton.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Uploading...';
        closeButton.disabled = true;
        cancelButton.disabled = true;
        setStatus('Solving the LRCLIB challenge and publishing...', 'info');
        updatePublish();
        let raw = '';
        try {
            raw = await bridge.publishLRCLib(payload);
        } catch (e) {
            raw = JSON.stringify({ ok: false, status: 0, body: String(e) });
        }
        let result: any = {};
        try { result = JSON.parse(raw || '{}'); } catch (_) { result = { ok: false, body: raw }; }
        busy = false;
        closeButton.disabled = false;
        cancelButton.disabled = false;
        publishButton.innerHTML = '<i class="fas fa-cloud-arrow-up"></i> Upload';
        if (result.ok) {
            let bodyJson: any = {};
            try { bodyJson = JSON.parse(result.body || '{}'); } catch (_) {}
            const recordId = Number(bodyJson?.id || bodyJson?.lyricsfileId || 0);
            if (recordId) {
                statusEl.innerHTML = `Published to LRCLIB. <a href="https://lrclib.net/lyrics/${recordId}" target="_blank" rel="noopener" style="color:var(--accent);">View record</a>`;
                statusEl.style.display = 'block';
                statusEl.style.color = 'var(--accent)';
            } else {
                setStatus('Published to LRCLIB.', 'success');
            }
            published = true;
            publishButton.innerHTML = '<i class="fas fa-check"></i> Published';
            publishButton.disabled = true;
            updatePublish();
        } else {
            let message = String(result.body || 'Upload failed.');
            try {
                const errorJson = JSON.parse(result.body || '{}');
                if (errorJson?.message) message = String(errorJson.message);
            } catch (_) {}
            setStatus(`Upload failed: ${message}`, 'error');
            updatePublish();
        }
    };

    button.addEventListener('click', open);
    closeButton.addEventListener('click', close);
    cancelButton.addEventListener('click', close);
    closeOnOutsideClick(modal, close);
    fileSelect.addEventListener('change', () => { void loadSidecar(); });
    existingConfirm.addEventListener('change', updatePublish);
    [titleInput, artistInput, albumInput, durationInput].forEach(input => {
        input.addEventListener('input', () => {
            updatePublish();
            scheduleExistingCheck();
        });
    });
    publishButton.addEventListener('click', () => { void publish(); });
}
