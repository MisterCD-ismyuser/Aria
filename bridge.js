// ── Bridge Module ──
// Wraps window.bridge (QWebChannel Python backend) with safe accessors.
// All bridge access goes through this module - never call window.bridge directly.

export function isReady() {
    return window.bridge && window.bridgeReady;
}

// ── Window Control ──
export function toggleFullscreen() {
    if (!isReady()) return;
    window.bridge.toggle_fullscreen();
}

export function isFullscreen() {
    if (!isReady()) return false;
    return window.bridge.is_fullscreen();
}

// ── Config ──
export function loadConfig() {
    if (!isReady()) return '{}';
    return window.bridge.load_config();
}

export function saveConfig(cfg) {
    if (!isReady()) return;
    window.bridge.save_config(JSON.stringify(cfg));
}

export function setCloseToTray(enabled) {
    if (!isReady() || !window.bridge.set_close_to_tray) return;
    try { window.bridge.set_close_to_tray(!!enabled); } catch (_) {}
}

export function setStartOnLogin(enabled) {
    if (!isReady() || !window.bridge.set_start_on_login) {
        return Promise.resolve(JSON.stringify({ ok: false, error: "Autostart is not available." }));
    }
    try {
        return Promise.resolve(window.bridge.set_start_on_login(!!enabled));
    } catch (e) {
        return Promise.resolve(JSON.stringify({ ok: false, error: String(e) }));
    }
}

// ── Optical Discs (CD/DVD/BD) ──
export function getCdStatus(device) {
    if (!isReady() || !window.bridge.cd_status) return '{}';
    return window.bridge.cd_status(device || '');
}

export async function cdIsBusy() {
    if (!isReady() || !window.bridge.cd_is_busy) return false;
    try { return !!(await window.bridge.cd_is_busy()); } catch (_) { return false; }
}

export function pickCdDevice() {
    if (!isReady() || !window.bridge.pick_cd_device) return '';
    return window.bridge.pick_cd_device();
}

export function ejectCd(device) {
    if (!isReady() || !window.bridge.cd_eject) return '{"ok":false,"error":"CD bridge unavailable"}';
    return window.bridge.cd_eject(device || '');
}

export function lookupCd(discId, device, force = false) {
    if (!isReady() || !window.bridge.cd_lookup) return;
    window.bridge.cd_lookup(discId || '', device || '', !!force);
}

export function forgetCdDisc(discId) {
    if (!isReady() || !window.bridge.cd_forget_disc) return false;
    return window.bridge.cd_forget_disc(discId || '');
}

export function playCd(device, index, tracksJson, metaJson) {
    if (!isReady() || !window.bridge.cd_play) return false;
    return window.bridge.cd_play(device || '', index || 0, tracksJson || '[]', metaJson || '{}');
}

export function playCdFiles(index, tracksJson) {
    if (!isReady() || !window.bridge.cd_play_files) return false;
    return window.bridge.cd_play_files(index || 0, tracksJson || '[]');
}

export function playCdFileIndex(index) {
    if (!isReady() || !window.bridge.cd_play_file_index) return false;
    return window.bridge.cd_play_file_index(index || 0);
}

export function reorderCdFiles(tracksJson, index) {
    if (!isReady() || !window.bridge.cd_reorder_files) return false;
    return window.bridge.cd_reorder_files(tracksJson || '[]', index || 0);
}

export function reorderCdTracks(tracksJson, index) {
    if (!isReady() || !window.bridge.cd_reorder_tracks) return false;
    return window.bridge.cd_reorder_tracks(tracksJson || '[]', index || 0);
}

export function updateCdFileCovers(coversJson) {
    if (!isReady() || !window.bridge.cd_update_file_covers) return false;
    return window.bridge.cd_update_file_covers(coversJson || '{}');
}

export function cdPause() {
    if (!isReady() || !window.bridge.cd_pause) return;
    window.bridge.cd_pause();
}

export function cdResume() {
    if (!isReady() || !window.bridge.cd_resume) return;
    window.bridge.cd_resume();
}

export function cdStop() {
    if (!isReady() || !window.bridge.cd_stop) return;
    window.bridge.cd_stop();
}

export function cdNext() {
    if (!isReady() || !window.bridge.cd_next) return;
    window.bridge.cd_next();
}

export function cdPrev() {
    if (!isReady() || !window.bridge.cd_prev) return;
    window.bridge.cd_prev();
}

export function cdSeek(positionMs) {
    if (!isReady() || !window.bridge.cd_seek) return;
    window.bridge.cd_seek(Math.max(0, Math.round(positionMs || 0)));
}

export function cdSetVolume(volume) {
    if (!isReady() || !window.bridge.cd_set_volume) return;
    window.bridge.cd_set_volume(Math.max(0, Math.min(1, Number(volume) || 0)));
}

export function scanCdData(device) {
    if (!isReady() || !window.bridge.cd_scan_data) return false;
    return window.bridge.cd_scan_data(device || '');
}

export function onCdDataScan(cb) {
    if (!isReady() || !window.bridge.cd_data_scan) return () => {};
    window.bridge.cd_data_scan.connect(cb);
    return () => {
        try { window.bridge.cd_data_scan.disconnect(cb); } catch (_) {}
    };
}

export function onCdDataCovers(cb) {
    if (!isReady() || !window.bridge.cd_data_covers) return () => {};
    window.bridge.cd_data_covers.connect(cb);
    return () => {
        try { window.bridge.cd_data_covers.disconnect(cb); } catch (_) {}
    };
}

export function cdSetRepeat(mode) {
    if (!isReady() || !window.bridge.cd_set_repeat) return;
    window.bridge.cd_set_repeat(String(mode || 'off'));
}

export function cdSetShuffle(enabled) {
    if (!isReady() || !window.bridge.cd_set_shuffle) return;
    window.bridge.cd_set_shuffle(!!enabled);
}

export function cdSetMeta(metaJson) {
    if (!isReady() || !window.bridge.cd_set_meta) return;
    window.bridge.cd_set_meta(metaJson || '{}');
}

export function ripCd(device, tracksJson, optionsJson) {
    if (!isReady() || !window.bridge.cd_rip) return false;
    return window.bridge.cd_rip(device || '', tracksJson || '[]', optionsJson || '{}');
}

export function cancelCdRip(job) {
    if (!isReady() || !window.bridge.cd_rip_cancel) return;
    window.bridge.cd_rip_cancel(job || 'rip');
}

export function estimateCdBackup(selectionJson, optionsJson) {
    if (!isReady() || !window.bridge.cd_backup_estimate) return '{}';
    return window.bridge.cd_backup_estimate(selectionJson || '[]', optionsJson || '{}');
}

export function startCdBackup(selectionJson, optionsJson) {
    if (!isReady() || !window.bridge.cd_backup_start) return false;
    return window.bridge.cd_backup_start(selectionJson || '[]', optionsJson || '{}');
}

export function cancelCdBackup(job) {
    if (!isReady() || !window.bridge.cd_backup_cancel) return;
    window.bridge.cd_backup_cancel(job || 'backup');
}

export function getCdBurnImages(outputDir) {
    if (!isReady() || !window.bridge.cd_burn_images) return '[]';
    return window.bridge.cd_burn_images(outputDir || '');
}

export function getCdBurnMedia(device) {
    if (!isReady() || !window.bridge.cd_burn_media) return '{}';
    return window.bridge.cd_burn_media(device || '');
}

export function startCdBurn(optionsJson) {
    if (!isReady() || !window.bridge.cd_burn_start) return false;
    return window.bridge.cd_burn_start(optionsJson || '{}');
}

export function startCdBackupBurn(selectionJson, optionsJson) {
    if (!isReady() || !window.bridge.cd_burn_backup_start) return false;
    return window.bridge.cd_burn_backup_start(selectionJson || '[]', optionsJson || '{}');
}

export function continueCdBurn() {
    if (!isReady() || !window.bridge.cd_burn_continue) return;
    window.bridge.cd_burn_continue();
}

export function getCdAudioMedia(device) {
    if (!isReady() || !window.bridge.cd_audio_media) return '{}';
    return window.bridge.cd_audio_media(device || '');
}

export function probeCdAudioMedia(device) {
    if (!isReady() || !window.bridge.cd_probe_audio_media) return;
    window.bridge.cd_probe_audio_media(device || '');
}

export function probeCdBurnMedia(device) {
    if (!isReady() || !window.bridge.cd_probe_burn_media) return;
    window.bridge.cd_probe_burn_media(device || '');
}

export function startCdAudioBurn(optionsJson) {
    if (!isReady() || !window.bridge.cd_audio_burn_start) return false;
    return window.bridge.cd_audio_burn_start(optionsJson || '{}');
}

export function cancelCdAudioBurn() {
    if (!isReady() || !window.bridge.cd_audio_burn_cancel) return;
    window.bridge.cd_audio_burn_cancel();
}

export function cancelCdBurn() {
    if (!isReady() || !window.bridge.cd_backup_cancel) return;
    window.bridge.cd_backup_cancel('burn');
}

export function saveCdMetadata(discId, device, tracksJson, metadataJson) {
    if (!isReady() || !window.bridge.cd_save_metadata) return false;
    return window.bridge.cd_save_metadata(discId || '', device || '', tracksJson || '[]', metadataJson || '{}');
}

export function onCdMetadataSaved(cb) {
    if (!isReady() || !window.bridge.cd_metadata_saved) return () => {};
    window.bridge.cd_metadata_saved.connect(cb);
    return () => {
        try { window.bridge.cd_metadata_saved.disconnect(cb); } catch (_) {}
    };
}

export function onCdPlayerState(cb) {
    if (!isReady() || !window.bridge.cd_player_state) return () => {};
    window.bridge.cd_player_state.connect(cb);
    return () => {
        try { window.bridge.cd_player_state.disconnect(cb); } catch (_) {}
    };
}

export function onCdTrackChanged(cb) {
    if (!isReady() || !window.bridge.cd_track_changed) return () => {};
    window.bridge.cd_track_changed.connect(cb);
    return () => {
        try { window.bridge.cd_track_changed.disconnect(cb); } catch (_) {}
    };
}

export function onCdPositionChanged(cb) {
    if (!isReady() || !window.bridge.cd_position_changed) return () => {};
    window.bridge.cd_position_changed.connect(cb);
    return () => {
        try { window.bridge.cd_position_changed.disconnect(cb); } catch (_) {}
    };
}

export function onCdVolumeChanged(cb) {
    if (!isReady() || !window.bridge.cd_volume_changed) return () => {};
    window.bridge.cd_volume_changed.connect(cb);
    return () => {
        try { window.bridge.cd_volume_changed.disconnect(cb); } catch (_) {}
    };
}

export function onCdPlayerError(cb) {
    if (!isReady() || !window.bridge.cd_player_error) return () => {};
    window.bridge.cd_player_error.connect(cb);
    return () => {
        try { window.bridge.cd_player_error.disconnect(cb); } catch (_) {}
    };
}

export function onCdState(cb) {
    if (!isReady() || !window.bridge.cd_state) return () => {};
    window.bridge.cd_state.connect(cb);
    return () => {
        try { window.bridge.cd_state.disconnect(cb); } catch (_) {}
    };
}

export function onCdMediaInfo(cb) {
    if (!isReady() || !window.bridge.cd_media_info) return () => {};
    window.bridge.cd_media_info.connect(cb);
    return () => {
        try { window.bridge.cd_media_info.disconnect(cb); } catch (_) {}
    };
}

export function onCdProgress(cb) {
    if (!isReady() || !window.bridge.cd_progress) return () => {};
    window.bridge.cd_progress.connect(cb);
    return () => {
        try { window.bridge.cd_progress.disconnect(cb); } catch (_) {}
    };
}

export function onCdDone(cb) {
    if (!isReady() || !window.bridge.cd_done) return () => {};
    window.bridge.cd_done.connect(cb);
    return () => {
        try { window.bridge.cd_done.disconnect(cb); } catch (_) {}
    };
}

export function onCdError(cb) {
    if (!isReady() || !window.bridge.cd_error) return () => {};
    window.bridge.cd_error.connect(cb);
    return () => {
        try { window.bridge.cd_error.disconnect(cb); } catch (_) {}
    };
}

export function onCdLog(cb) {
    if (!isReady() || !window.bridge.cd_log) return () => {};
    window.bridge.cd_log.connect(cb);
    return () => {
        try { window.bridge.cd_log.disconnect(cb); } catch (_) {}
    };
}

export function scanCdRestore(device) {
    if (!isReady() || !window.bridge.cd_restore_scan) return false;
    return window.bridge.cd_restore_scan(device || '');
}

export function startCdRestore(mode, targetRoot) {
    if (!isReady() || !window.bridge.cd_restore_start) return false;
    return window.bridge.cd_restore_start(mode || 'merge', targetRoot || '');
}

export function cancelCdRestore() {
    if (!isReady() || !window.bridge.cd_restore_cancel) return;
    window.bridge.cd_restore_cancel();
}

export function startConvert(optionsJson) {
    if (!isReady() || !window.bridge.convert_start) return false;
    return window.bridge.convert_start(optionsJson || '{}');
}

export function cancelConvert() {
    if (!isReady() || !window.bridge.convert_cancel) return;
    window.bridge.convert_cancel();
}

export function resolveConvertConflicts(actionsJson) {
    if (!isReady() || !window.bridge.convert_resolve_conflicts) return false;
    return window.bridge.convert_resolve_conflicts(actionsJson || '[]');
}

export function onConvertProgress(cb) {
    if (!isReady() || !window.bridge.convert_progress) return () => {};
    window.bridge.convert_progress.connect(cb);
    return () => { try { window.bridge.convert_progress.disconnect(cb); } catch (_) {} };
}

export function onConvertDone(cb) {
    if (!isReady() || !window.bridge.convert_done) return () => {};
    window.bridge.convert_done.connect(cb);
    return () => { try { window.bridge.convert_done.disconnect(cb); } catch (_) {} };
}

export function onConvertError(cb) {
    if (!isReady() || !window.bridge.convert_error) return () => {};
    window.bridge.convert_error.connect(cb);
    return () => { try { window.bridge.convert_error.disconnect(cb); } catch (_) {} };
}

export function onConvertLog(cb) {
    if (!isReady() || !window.bridge.convert_log) return () => {};
    window.bridge.convert_log.connect(cb);
    return () => { try { window.bridge.convert_log.disconnect(cb); } catch (_) {} };
}

export function onConvertConflicts(cb) {
    if (!isReady() || !window.bridge.convert_conflicts) return () => {};
    window.bridge.convert_conflicts.connect(cb);
    return () => { try { window.bridge.convert_conflicts.disconnect(cb); } catch (_) {} };
}

export function onCdRestoreReady(cb) {
    if (!isReady() || !window.bridge.cd_restore_ready) return () => {};
    window.bridge.cd_restore_ready.connect(cb);
    return () => {
        try { window.bridge.cd_restore_ready.disconnect(cb); } catch (_) {}
    };
}

export function onCdMetadata(cb) {
    if (!isReady() || !window.bridge.cd_metadata) return () => {};
    window.bridge.cd_metadata.connect(cb);
    return () => {
        try { window.bridge.cd_metadata.disconnect(cb); } catch (_) {}
    };
}

// ── Editor History (lyrics undo history, stored in its own file) ──
export function getEditorHistory() {
    if (!isReady()) return Promise.resolve(null);
    try {
        const raw = window.bridge.get_editor_history();
        if (raw && typeof raw.then === 'function') {
            return raw.then(r => {
                try { return JSON.parse(String(r || 'null')); }
                catch (_) { return null; }
            });
        }
        try { return Promise.resolve(JSON.parse(String(raw || 'null'))); }
        catch (_) { return Promise.resolve(null); }
    } catch (_) { return Promise.resolve(null); }
}

export function saveEditorHistory(data) {
    if (!isReady()) return;
    window.bridge.save_editor_history(JSON.stringify(data));
}

// ── Editor Session (working copy / unsaved work, own file) ──
export function getEditorSession() {
    if (!isReady()) return Promise.resolve(null);
    try {
        const raw = window.bridge.get_editor_session();
        if (raw && typeof raw.then === 'function') {
            return raw.then(r => {
                try { return JSON.parse(String(r || 'null')); }
                catch (_) { return null; }
            });
        }
        try { return Promise.resolve(JSON.parse(String(raw || 'null'))); }
        catch (_) { return Promise.resolve(null); }
    } catch (_) { return Promise.resolve(null); }
}

export function saveEditorSession(data) {
    if (!isReady()) return;
    window.bridge.save_editor_session(JSON.stringify(data));
}

export async function getLicense() {
    if (!isReady()) return '';
    try { return String(await window.bridge.get_license()) || ''; }
    catch (_) { return ''; }
}

export async function getAppVersion() {
    if (!isReady()) return '';
    try { return String(await window.bridge.get_app_version()) || ''; }
    catch (_) { return ''; }
}

// ── External files / file associations ──
export function takePendingOpenFiles() {
    if (!isReady()) return '[]';
    try { return window.bridge.take_pending_open_files(); } catch (_) { return '[]'; }
}

export function resolveOpenFiles(pathsJson) {
    if (!isReady()) return '{"songs":[],"errors":[]}';
    try { return window.bridge.resolve_open_files(pathsJson); }
    catch (_) { return '{"songs":[],"errors":[]}'; }
}

export async function getFileAssociationStatus() {
    if (!isReady()) return '{}';
    try { return String(await window.bridge.get_file_association_status()) || '{}'; }
    catch (_) { return '{}'; }
}

export async function setDefaultAudioPlayer() {
    if (!isReady()) return '{"ok":false,"error":"Bridge not ready"}';
    try { return String(await window.bridge.set_default_audio_player()) || '{}'; }
    catch (_) { return '{"ok":false,"error":"Request failed"}'; }
}

export async function exportDiagnostics() {
    if (!isReady()) return '{"ok":false,"error":"Bridge not ready"}';
    try { return String(await window.bridge.export_diagnostics()) || '{}'; }
    catch (_) { return '{"ok":false,"error":"Request failed"}'; }
}

// ── Models ──
export function getModelsStatus(cb) {
    if (!isReady()) return;
    window.bridge.get_models_status(cb);
}

let _modelDownloadCbs = {};
let _modelDownloadWired = false;

export function downloadModel(key, cb) {
    if (!isReady()) return;
    if (!_modelDownloadWired && window.bridge.model_download_done) {
        _modelDownloadWired = true;
        window.bridge.model_download_done.connect((k, json) => {
            const fn = _modelDownloadCbs[k];
            if (fn) {
                try { fn(json); } catch (_) {}
                delete _modelDownloadCbs[k];
            }
        });
    }
    _modelDownloadCbs[key] = cb;
    window.bridge.download_model(key);
}

export function deleteModel(key, cb) {
    if (!isReady()) return;
    window.bridge.delete_model(key, cb);
}

export function checkModelCache(key, cb) {
    if (!isReady()) { cb && cb('{"cached":false}'); return; }
    window.bridge.check_model_cache(key, cb);
}

// ── Setup & Install ──
export function checkSetup(cb) {
    if (!isReady()) return;
    window.bridge.check_setup(cb);
}

export function installPackages(variant) {
    if (!isReady()) return;
    window.bridge.install_packages(variant);
}

export function getAutoTimeMemoryPlan(modelKey, useDemucs, separatorType, demucsModel, cb) {
    if (!isReady() || !window.bridge.get_auto_time_memory_plan) {
        if (cb) cb('{"low":false}');
        return;
    }
    window.bridge.get_auto_time_memory_plan(modelKey, useDemucs, separatorType, demucsModel, cb);
}

export function uninstallAutoTimePackages() {
    if (!isReady()) return;
    window.bridge.uninstall_auto_time_packages();
}

export function onAutoTimeUninstallDone(cb) {
    if (!isReady() || !window.bridge.auto_time_uninstall_done) return;
    window.bridge.auto_time_uninstall_done.connect(cb);
}

// ── Auto-Time ──
export function runAutoTime(audioPath, lang, useDemucs, modelKey, demucsModel, separatorType) {
    if (!isReady()) return;
    window.bridge.run_auto_time(audioPath, lang, useDemucs, modelKey, demucsModel, separatorType);
}

export function showDesktopNotification(title, body) {
    if (!isReady()) return;
    window.bridge.show_desktop_notification(title, body);
}

export function playSound(name) {
    if (!isReady()) return;
    window.bridge.play_sound(name);
}

export function cancel() {
    if (!isReady()) return;
    window.bridge.cancel();
}

// ── File I/O ──
export function saveFileToPath(filepath, content) {
    if (!isReady()) return false;
    // Handle Uint8Array (binary data) by base64-encoding for the Python bridge
    if (content instanceof Uint8Array) {
        let binary = '';
        for (let i = 0; i < content.byteLength; i++) {
            binary += String.fromCharCode(content[i]);
        }
        const base64 = btoa(binary);
        return window.bridge.save_file_to_path(filepath, '::base64::' + base64);
    }
    return window.bridge.save_file_to_path(filepath, content);
}

export function saveDebugFile(name, content) {
    if (!isReady()) return;
    window.bridge.save_debug_file(name, content);
}

export function renameFile(oldPath, newPath) {
    if (!isReady()) return false;
    return window.bridge.rename_file(oldPath, newPath);
}

// Forward a JS-side log message to the Python terminal via the
// debug_log signal. Used by the console.log shim in app.js to make
// aria-player-tagged logs visible in the same stream as Python logs.
//
// Buffers messages that arrive before the bridge is ready, and flushes
// them on bridge-ready (with a setTimeout poll as a safety net for the
// case where the event already fired before we registered the listener).
const _jsLogBuffer = [];
let _jsLogBufferFlushed = false;

function _flushJsLogBuffer() {
    if (_jsLogBufferFlushed) return;
    if (typeof window === "undefined") return;
    if (!isReady()) return;
    _jsLogBufferFlushed = true;
    while (_jsLogBuffer.length > 0) {
        const m = _jsLogBuffer.shift();
        try { window.bridge.js_log(m); } catch (_) {}
    }
}

let _jsLogReadyPolls = 0;
function _pollJsLogReady() {
    if (_jsLogBufferFlushed || isReady()) { _flushJsLogBuffer(); return; }
    if (_jsLogReadyPolls++ > 20) return; // give up after ~1s
    setTimeout(_pollJsLogReady, 50);
}

export function jsLog(message) {
    if (isReady()) {
        try { window.bridge.js_log(String(message)); } catch (_) {}
    } else {
        _jsLogBuffer.push(String(message));
    }
}

export function initJsLogBridge() {
    if (window.bridgeReady) {
        _flushJsLogBuffer();
    } else if (typeof document !== "undefined") {
        document.addEventListener("bridge-ready", _flushJsLogBuffer, { once: true });
    }
    setTimeout(_pollJsLogReady, 0);
}

// ── Themes ──
export function loadThemes() {
    if (!isReady()) return null;
    return window.bridge.load_themes();
}

export function saveThemes(json) {
    if (!isReady()) return;
    window.bridge.save_themes(json);
}

export function setTaskbarIcon(bgPanel, accent) {
    if (!isReady()) return;
    window.bridge.set_taskbar_icon(bgPanel, accent);
}

// ── Lyrics Detection ──
export function findLyricsForAudio(path, cb) {
    if (!isReady()) return;
    window.bridge.find_lyrics_for_audio(path, cb);
}

export function findLyricsForAudioAsync(path) {
    if (!isReady()) return Promise.resolve('');
    return new Promise((resolve) => {
        window.bridge.find_lyrics_for_audio(path, (result) => {
            resolve(result || '');
        });
    });
}

// List ALL sidecar lyrics files for an audio path (resolves to an array of paths).
export function listLyricsFiles(path) {
    if (!isReady()) return Promise.resolve([]);
    return new Promise((resolve) => {
        window.bridge.list_lyrics_files(path || '', (result) => {
            try { resolve(JSON.parse(String(result || '[]'))); }
            catch (_) { resolve([]); }
        });
    });
}

export function getAudioPath(cb) {
    if (!isReady()) return;
    window.bridge.get_audio_path(cb);
}

// ── Signal Wiring ──
export function onProgress(cb) {
    if (!isReady() || !window.bridge.progress) return;
    window.bridge.progress.connect(cb);
}

export function onDebugLog(cb) {
    if (!isReady() || !window.bridge.debug_log) return;
    window.bridge.debug_log.connect(cb);
}

export function onError(cb) {
    if (!isReady() || !window.bridge.error) return;
    window.bridge.error.connect(cb);
}

export function offProgress(cb) {
    if (!isReady() || !window.bridge.progress) return;
    window.bridge.progress.disconnect(cb);
}

// ── Translation pipeline signals ──

export function onModelDownloadProgress(cb) {
    if (!isReady() || !window.bridge.model_download_progress) return;
    window.bridge.model_download_progress.connect(cb);
}

export function offModelDownloadProgress(cb) {
    if (!isReady() || !window.bridge.model_download_progress) return;
    window.bridge.model_download_progress.disconnect(cb);
}

export function offDebugLog(cb) {
    if (!isReady() || !window.bridge.debug_log) return;
    window.bridge.debug_log.disconnect(cb);
}

export function offError(cb) {
    if (!isReady() || !window.bridge.error) return;
    window.bridge.error.disconnect(cb);
}

// ── Player Event Subscription ──

export function onPlayerEvent(cb) {
    if (!isReady() || !window.bridge.player_event) return;
    window.bridge.player_event.connect(cb);
}

export function offPlayerEvent(cb) {
    if (!isReady() || !window.bridge.player_event) return;
    try { window.bridge.player_event.disconnect(cb); } catch (_) {}
}

// ── Page Loaded Check ──

export function isPageLoaded() {
    if (!isReady()) return false;
    try { return window.bridge.is_page_loaded(); } catch (_) { return false; }
}

export function getAudiobookRoot() {
    if (!isReady()) return '';
    try { return window.bridge.get_audiobook_root(); } catch (_) { return ''; }
}

export function setAudiobookRoot(path) {
    if (!isReady()) return;
    try { window.bridge.set_audiobook_root(path); } catch (_) {}
}

export async function getAudiobooks() {
    if (!isReady()) return '[]';
    try { return await window.bridge.get_audiobooks(); } catch (_) { return '[]'; }
}

export async function getAudiobook(bookId) {
    if (!isReady()) return 'null';
    try { return await window.bridge.get_audiobook(bookId); } catch (_) { return 'null'; }
}

export async function scanAudiobookFolder(path) {
    if (!isReady()) return;
    try { await window.bridge.scan_audiobook_folder(path); } catch (_) {}
}

export async function scanAllAudiobookFolders() {
    if (!isReady()) return;
    try { await window.bridge.scan_all_audiobook_folders(); } catch (_) {}
}

export async function updateAudiobook(bookId, title, author, series, bookNumber, description, coverArt) {
    if (!isReady()) return;
    try { await window.bridge.update_audiobook(bookId, title, author, series, bookNumber, description, coverArt); } catch (_) {}
}

export async function downloadAudiobookCoverFromUrl(bookId, url) {
    if (!isReady()) return "";
    try { return await window.bridge.download_audiobook_cover_from_url(bookId, url) || ""; } catch (_) { return ""; }
}

export async function writeAudiobookMetadata(bookId) {
    if (!isReady()) return '{"written":0,"skipped":0,"errors":[]}';
    try { return await window.bridge.write_audiobook_metadata(bookId) || '{"written":0,"skipped":0,"errors":[]}'; } catch (_) { return '{"written":0,"skipped":0,"errors":[]}'; }
}

export async function deleteAudiobook(bookId) {
    if (!isReady()) return;
    try { await window.bridge.delete_audiobook(bookId); } catch (_) {}
}

export async function removeFolderAudiobooks(folderPath) {
    if (!isReady()) return 0;
    try { return await window.bridge.remove_folder_audiobooks(folderPath); } catch (_) { return 0; }
}

export function setAudiobookFolders(foldersJson) {
    if (!isReady()) return;
    try { window.bridge.set_audiobook_folders(foldersJson); } catch (_) {}
}

export async function getAudiobookFolders() {
    if (!isReady()) return '[]';
    try { return await window.bridge.get_audiobook_folders(); } catch (_) { return '[]'; }
}

export async function getHttpPort() {
    if (!isReady()) {
        return 0;
    }
    try {
        const port = await window.bridge.get_http_port();
        return port || 0;
    } catch (_e) {
        return 0;
    }
}

export function setRepeatMode(payload) {
    if (!isReady()) return;
    window.bridge.set_repeat_mode(payload);
}

// ── Shuffle ──
// Aria's shuffle is a one-shot reorder. After the JS queue reorders, notify
// Python so the MPRIS service can flash the desktop widget's shuffle button.
export function notifyShuffle() {
    if (!isReady()) return;
    window.bridge.notify_shuffle();
}

// ── Radio cover ──
// The frontend finds radio artwork via a DuckDuckGo image search. Push the
// chosen URL to Python so the MPRIS widget can show it as album art.
export function setRadioCover(url) {
    if (!isReady()) return;
    window.bridge.set_radio_cover(url);
}

// ── Library ──
export function getLibrary() {
    if (!isReady()) return '[]';
    return window.bridge.get_library();
}

export function getSong(songId) {
    if (!isReady()) return '{}';
    return window.bridge.get_song(songId);
}

export function searchSongs(query) {
    if (!isReady()) return '[]';
    return window.bridge.search_songs(query);
}

export function insertSong(songJson) {
    if (!isReady()) return -1;
    return window.bridge.insert_song(songJson);
}

export function updateSong(songJson) {
    if (!isReady()) return false;
    return window.bridge.update_song(songJson);
}

export function deleteLibrarySong(songId) {
    if (!isReady()) return false;
    return window.bridge.delete_library_song(songId);
}

export function setSongRating(songId, rating) {
    if (!isReady()) return;
    window.bridge.set_song_rating(songId, rating);
}

export function setSongExcludeSmartDj(songId, exclude) {
    if (!isReady()) return;
    window.bridge.set_song_exclude_smart_dj(songId, !!exclude);
}

export async function getLyrics(songId, source = 'online') {
    if (!isReady()) return { content: '', format: '' };
    try {
        const raw = window.bridge.get_lyrics(String(songId == null ? '' : songId), source);
        const value = (raw && typeof raw.then === 'function') ? await raw : raw;
        if (!value) return { content: '', format: '' };
        const parsed = JSON.parse(value);
        // Backwards compat: plain string → {content, format}
        if (typeof parsed === 'string') return { content: parsed, format: '' };
        return { content: parsed.content || '', format: parsed.format || '' };
    } catch (_) {
        return { content: '', format: '' };
    }
}

export function saveLyrics(songId, content, source = '', fmt = '') {
    if (!isReady()) return;
    window.bridge.save_lyrics(songId, JSON.stringify(content), source, fmt);
}

export async function getLastSource(songId) {
    if (!isReady()) return '';
    try {
        const raw = window.bridge.get_last_source(String(songId == null ? '' : songId));
        return (raw && typeof raw.then === 'function') ? await raw : (raw || '');
    } catch (_) {
        return '';
    }
}

export function setLastSource(songId, key) {
    if (!isReady()) return;
    return window.bridge.set_last_source(songId, key);
}

export async function clearLyricsCache(songId, source = 'online') {
    if (!isReady()) return false;
    try {
        const raw = await window.bridge.clear_lyrics_cache(Number(songId) || 0, source || 'online');
        const data = JSON.parse(raw || '{}');
        return !!data.ok;
    } catch (_) {
        return false;
    }
}

export async function getLyricsTranslation(songId) {
    if (!isReady()) return '';
    try {
        const raw = await window.bridge.get_lyrics_translation(String(songId == null ? '' : songId));
        if (!raw) return '';
        return JSON.parse(raw) || '';
    } catch (_) { return ''; }
}

export async function findTranslationForAudio(audioPath) {
    if (!isReady()) return '';
    try {
        const raw = await window.bridge.find_translation_for_audio(audioPath || '');
        return JSON.parse(raw) || '';
    } catch (_) { return ''; }
}

export function saveLyricsTranslation(songId, content, sidecarPath, formatContent) {
    if (!isReady()) return;
    window.bridge.save_lyrics_translation(String(songId == null ? '' : songId), JSON.stringify(content || ''), sidecarPath || '', formatContent || '');
}

export function clearLyricsTranslation(songId, audioPath, cb) {
    if (!isReady()) { cb && cb('{"cleared":false}'); return; }
    window.bridge.clear_lyrics_translation(String(songId == null ? '' : songId), audioPath || '', cb);
}

export function getLyricsTranslationVisible(songId, cb) {
    if (!isReady()) { cb && cb('{"visible":-1}'); return; }
    window.bridge.get_lyrics_translation_visible(String(songId == null ? '' : songId), cb);
}

export function setLyricsTranslationVisible(songId, visible) {
    if (!isReady()) return;
    window.bridge.set_lyrics_translation_visible(String(songId == null ? '' : songId), String(visible ? 1 : 0));
}

export function setAllLyricsTranslationVisible(visible) {
    if (!isReady()) return;
    window.bridge.set_all_lyrics_translation_visible(String(visible ? 1 : 0));
}

export function exportLyrics() {
    if (!isReady()) return '{}';
    return window.bridge.export_lyrics();
}

export function countUnexportedLyrics() {
    if (!isReady()) return 0;
    return window.bridge.count_unexported_lyrics();
}

export function clearPlayCount(songId) {
    if (!isReady()) return;
    window.bridge.clear_play_count(songId);
}

export function searchLRCLib(query) {
    if (!isReady()) return Promise.resolve("[]");
    return new Promise((resolve) => {
        _pendingLRCLibSearches.set(query, resolve);
        window.bridge.search_lrclib(query);
    });
}

export function fetchLRCLib(id) {
    if (!isReady()) return Promise.resolve("{}");
    return new Promise((resolve) => {
        _pendingLRCLibRecords.set(String(id), resolve);
        window.bridge.fetch_lrclib(id);
    });
}

export function publishLRCLib(payload) {
    if (!isReady() || !window.bridge.publish_lrclib) {
        return Promise.resolve(JSON.stringify({ ok: false, status: 0, body: "Bridge not ready" }));
    }
    const jobId = "pub-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
    return new Promise((resolve) => {
        _pendingLRCLibPublishes.set(jobId, resolve);
        try {
            window.bridge.publish_lrclib(JSON.stringify({ ...payload, job_id: jobId }));
        } catch (e) {
            _pendingLRCLibPublishes.delete(jobId);
            resolve(JSON.stringify({ ok: false, status: 0, body: String(e) }));
        }
    });
}

export function checkForUpdates() {
    if (!isReady() || !window.bridge.check_for_updates) {
        return Promise.resolve(JSON.stringify({ ok: false, error: "Automatic updates are not available in this build." }));
    }
    return new Promise((resolve) => {
        _pendingUpdateCheck = { resolve };
        try {
            window.bridge.check_for_updates();
        } catch (e) {
            _pendingUpdateCheck = null;
            resolve(JSON.stringify({ ok: false, error: String(e) }));
        }
    });
}

export function getUpdateNotes(version) {
    if (!isReady() || !window.bridge.get_update_notes) {
        return Promise.resolve(JSON.stringify({ ok: false, error: "Update notes are not available." }));
    }
    const key = String(version || "");
    return new Promise((resolve) => {
        _pendingUpdateNotes.set(key, resolve);
        try {
            window.bridge.get_update_notes(key);
        } catch (e) {
            _pendingUpdateNotes.delete(key);
            resolve(JSON.stringify({ ok: false, error: String(e) }));
        }
    });
}

export function installUpdate(onProgress) {
    if (!isReady() || !window.bridge.install_update) {
        return {
            jobId: "",
            promise: Promise.resolve(JSON.stringify({ ok: false, error: "Automatic updates are not available in this build." })),
        };
    }
    const jobId = "upd-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
    const promise = new Promise((resolve) => {
        _pendingUpdateInstalls.set(jobId, { resolve, onProgress });
        try {
            window.bridge.install_update(JSON.stringify({ job_id: jobId }));
        } catch (e) {
            _pendingUpdateInstalls.delete(jobId);
            resolve(JSON.stringify({ ok: false, error: String(e) }));
        }
    });
    return { jobId, promise };
}

export function cancelUpdate(jobId) {
    if (!isReady() || !window.bridge.cancel_update || !jobId) return;
    try { window.bridge.cancel_update(String(jobId)); } catch (_) {}
}

export function restartForUpdate() {
    if (!isReady() || !window.bridge.restart_for_update) {
        return Promise.resolve(JSON.stringify({ ok: false, error: "Restart is not available." }));
    }
    try {
        return Promise.resolve(window.bridge.restart_for_update());
    } catch (e) {
        return Promise.resolve(JSON.stringify({ ok: false, error: String(e) }));
    }
}

// LRCLIB async result listener - resolves pending Promises when Python emits results
const _pendingLRCLibSearches = new Map();
const _pendingLRCLibRecords = new Map();
const _pendingLRCLibPublishes = new Map();
const _pendingRadioFetches = new Map();
let _pendingUpdateCheck = null;
const _pendingUpdateNotes = new Map();
const _pendingUpdateInstalls = new Map();

function _connectLRCLibSignal() {
    if (!isReady() || !window.bridge.lrclib_result) return;
    window.bridge.lrclib_result.connect((query, result) => {
        const resolve = _pendingLRCLibSearches.get(query);
        if (resolve) {
            _pendingLRCLibSearches.delete(query);
            resolve(result || "[]");
        }
    });
    if (window.bridge.lrclib_record_result) {
        window.bridge.lrclib_record_result.connect((id, result) => {
            const resolve = _pendingLRCLibRecords.get(String(id));
            if (resolve) {
                _pendingLRCLibRecords.delete(String(id));
                resolve(result || "{}");
            }
        });
    }
    if (window.bridge.lrclib_publish_result) {
        window.bridge.lrclib_publish_result.connect((jobId, result) => {
            const resolve = _pendingLRCLibPublishes.get(String(jobId));
            if (resolve) {
                _pendingLRCLibPublishes.delete(String(jobId));
                resolve(result || "{}");
            }
        });
    }
}

function _connectUpdateSignals() {
    if (!isReady()) return;
    if (window.bridge.update_check_result) {
        window.bridge.update_check_result.connect((result) => {
            const pending = _pendingUpdateCheck;
            _pendingUpdateCheck = null;
            if (pending) pending.resolve(result || '{"ok":false}');
        });
    }
    if (window.bridge.update_notes_result) {
        window.bridge.update_notes_result.connect((version, result) => {
            const resolve = _pendingUpdateNotes.get(String(version));
            if (resolve) {
                _pendingUpdateNotes.delete(String(version));
                resolve(result || '{"ok":false}');
            }
        });
    }
    if (window.bridge.update_progress) {
        window.bridge.update_progress.connect((jobId, downloaded, total) => {
            const entry = _pendingUpdateInstalls.get(String(jobId));
            if (entry && typeof entry.onProgress === 'function') {
                entry.onProgress(Number(downloaded) || 0, Number(total) || 0);
            }
        });
    }
    if (window.bridge.update_result) {
        window.bridge.update_result.connect((jobId, result) => {
            const entry = _pendingUpdateInstalls.get(String(jobId));
            if (entry) {
                _pendingUpdateInstalls.delete(String(jobId));
                entry.resolve(result || '{"ok":false}');
            }
        });
    }
}

function _connectRadioSignal() {
    if (!isReady() || !window.bridge.radio_stations_ready) return;
    window.bridge.radio_stations_ready.connect((fetchId, result) => {
        const resolve = _pendingRadioFetches.get(fetchId);
        if (resolve) {
            _pendingRadioFetches.delete(fetchId);
            resolve(result || "[]");
        }
    });
}

// Connect once bridge is ready
if (isReady()) {
    _connectLRCLibSignal();
    _connectRadioSignal();
    _connectUpdateSignals();
} else {
    document.addEventListener('bridge-ready', () => {
        _connectLRCLibSignal();
        _connectRadioSignal();
        _connectUpdateSignals();
    }, { once: true });
}

export function getAllAlbums() {
    if (!isReady()) return "[]";
    return window.bridge.get_all_albums();
}
export function getSystemFonts() {
    if (!isReady()) return '[]';
    try { return window.bridge.get_system_fonts(); } catch (_) { return '[]'; }
}
export function searchMetadata(artist, album, title, isAlbum) {
    if (!isReady()) return Promise.resolve("[]");
    return window.bridge.search_metadata(artist, album, title, isAlbum);
}

export function getReleaseGroupGenres(mbid) {
    if (!isReady()) return Promise.resolve('{"genres":"","tags":""}');
    return window.bridge.get_release_group_genres(mbid);
}

export function setSongFavorite(songId, favorite) {
    if (!isReady()) return;
    window.bridge.set_song_favorite(songId, favorite);
}

export function recordSongPlay(songId) {
    if (!isReady()) return;
    window.bridge.record_song_play(songId);
}

export function getSongCount() {
    if (!isReady()) return 0;
    return window.bridge.get_song_count();
}

export function getHomeBanner() {
    if (!isReady()) return '[]';
    return window.bridge.get_home_banner();
}

export function getHomeStats() {
    if (!isReady()) return '{}';
    return window.bridge.get_home_stats();
}

export function getMostPlayed() {
    if (!isReady()) return '[]';
    return window.bridge.get_most_played();
}

export function getRecentlyPlayed() {
    if (!isReady()) return '[]';
    return window.bridge.get_recently_played();
}

export function getRandomSongs() {
    if (!isReady()) return '[]';
    return window.bridge.get_random_songs();
}

export function getFavoriteSongs() {
    if (!isReady()) return '[]';
    return window.bridge.get_favorite_songs();
}

export function getRediscoverSongs() {
    if (!isReady()) return '[]';
    return window.bridge.get_rediscover_songs();
}

// ── Playlists ──
export function getPlaylists() {
    if (!isReady()) return '[]';
    return window.bridge.get_playlists();
}

export function createPlaylist(name, color = '') {
    if (!isReady()) return 0;
    return window.bridge.create_playlist(name, color);
}

export function renamePlaylist(id, name) {
    if (!isReady()) return;
    window.bridge.rename_playlist(id, name);
}

export function setPlaylistColor(id, color) {
    if (!isReady()) return;
    return window.bridge.set_playlist_color(id, color);
}

export function deletePlaylist(id) {
    if (!isReady()) return;
    window.bridge.delete_playlist(id);
}

export function reorderPlaylists(orderedIds) {
    if (!isReady()) return false;
    return window.bridge.reorder_playlists(JSON.stringify(orderedIds || []));
}

export function getPlaylistSongs(id) {
    if (!isReady()) return '[]';
    return window.bridge.get_playlist_songs(id);
}

export function addSongToPlaylist(playlistId, songId) {
    if (!isReady()) return false;
    return window.bridge.add_song_to_playlist(playlistId, songId);
}

export function removeSongFromPlaylist(playlistId, songId) {
    if (!isReady()) return;
    window.bridge.remove_song_from_playlist(playlistId, songId);
}

export function reorderPlaylist(playlistId, orderedSongIds) {
    if (!isReady()) return false;
    return window.bridge.reorder_playlist(playlistId, JSON.stringify(orderedSongIds || []));
}

export function pickPlaylistCover(id) {
    if (!isReady()) return '';
    return window.bridge.pick_playlist_cover(id);
}

export function setPlaylistCover(id, path) {
    if (!isReady()) return;
    window.bridge.set_playlist_cover(id, path);
}

export function savePlaylistCover(id, source) {
    if (!isReady()) return '';
    return window.bridge.save_playlist_cover(id, source);
}

export function clearPlaylistCover(id) {
    if (!isReady()) return;
    window.bridge.clear_playlist_cover(id);
}

// ── Library Import ──
export function importFolder(folderPath, scope = 'none', minDurationSec = 0, detectFeatures = true) {
    if (!isReady()) return;
    window.bridge.import_folder(JSON.stringify({
        path: folderPath,
        scope: String(scope || 'none'),
        min_duration: minDurationSec || 0,
        detect_features: String(!!detectFeatures),
    }));
}

export function startLookupScan(scope) {
    if (!isReady()) return '{}';
    return window.bridge.start_lookup_scan(String(scope || 'full'));
}

export function getBpmKeyEstimate() {
    if (!isReady()) return '{}';
    return window.bridge.get_bpm_key_estimate();
}

export function countAudioFiles(path) {
    if (!isReady()) return 0;
    return window.bridge.count_audio_files(String(path));
}

export function getSmartDj(seedId, excludeIds = []) {
    if (!isReady()) return '[]';
    return window.bridge.get_smart_dj(seedId, JSON.stringify(excludeIds));
}

export function getGenreMoods() {
    if (!isReady()) return '[]';
    try { return window.bridge.get_genre_moods(); } catch (_) { return '[]'; }
}

export function getGenreMoodsDetailed() {
    if (!isReady()) return '[]';
    try { return window.bridge.get_genre_moods_detailed(); } catch (_) { return '[]'; }
}

export function getGenreSongs(genre) {
    if (!isReady()) return '[]';
    try { return window.bridge.get_genre_songs(genre); } catch (_) { return '[]'; }
}

export function getSmartDjByGenre(genre, excludeIds = [], limit = 30) {
    if (!isReady()) return '[]';
    return window.bridge.get_smart_dj_by_genre(genre, JSON.stringify(excludeIds), limit);
}

export function enableQueueDetectFeatures() {
    if (!isReady()) return;
    window.bridge.enable_queue_detect_features();
}

export function enableQueueFetchArtistImages() {
    if (!isReady()) return;
    window.bridge.enable_queue_fetch_artist_images();
}

export function pickWakeSound() {
    if (!isReady() || !window.bridge.pick_wake_sound) return '';
    return window.bridge.pick_wake_sound();
}

export function pickFolder() {
    if (!isReady()) return '';
    return window.bridge.pick_folder();
}

export function getLibraryFolders() {
    if (!isReady()) return '[]';
    try { return window.bridge.get_library_folders(); } catch (_) { return '[]'; }
}

export function removeFolderSongs(folderPath) {
    if (!isReady()) return 0;
    try { return window.bridge.remove_folder_songs(folderPath); } catch (_) { return 0; }
}

export function queuePendingSongs() {
    if (!isReady()) return '{"job_id":"","status":"unavailable"}';
    try { return window.bridge.queue_pending_songs(); } catch (_) { return '{"job_id":"","status":"error"}'; }
}

export function startFileTagScan() {
    if (!isReady()) return '{"job_id":"","status":"unavailable"}';
    try { return window.bridge.start_file_tag_scan(); } catch (_) { return '{"job_id":"","status":"error"}'; }
}

export function startBpmKeyScan() {
    if (!isReady()) return '{"job_id":"","status":"unavailable"}';
    try { return window.bridge.start_bpm_key_scan(); } catch (_) { return '{"job_id":"","status":"error"}'; }
}

export function startArtistImageScan() {
    if (!isReady()) return '{"job_id":"","status":"unavailable"}';
    try { return window.bridge.start_artist_image_scan(); } catch (_) { return '{"job_id":"","status":"error"}'; }
}

export function startGenreEnrichment(scope) {
    if (!isReady()) return '{"job_id":"","status":"unavailable"}';
    try { return window.bridge.start_genre_enrichment(scope || 'all'); } catch (_) { return '{"job_id":"","status":"error"}'; }
}

export function queueAllSongs() {
    if (!isReady()) return '{"job_id":"","status":"unavailable"}';
    try { return window.bridge.queue_all_songs(); } catch (_) { return '{"job_id":"","status":"error"}'; }
}

export function getScanStatus(jobId) {
    if (!isReady()) return '{"done":true,"unknown":true}';
    try { return window.bridge.get_scan_status(jobId); } catch (_) { return '{"done":true,"unknown":true}'; }
}

export function getMissingMetadataCount(checkBpmKey = true) {
    if (!isReady()) return 0;
    try { return window.bridge.get_missing_metadata_count(!!checkBpmKey); } catch (_) { return 0; }
}

export function getMissingByField() {
    if (!isReady()) return '{}';
    try { return window.bridge.get_missing_by_field(); } catch (_) { return '{}'; }
}

export function getAbsentMetadataCount() {
    if (!isReady()) return 0;
    try { return window.bridge.get_absent_metadata_count(); } catch (_) { return 0; }
}

export function purgeMissingFiles() {
    if (!isReady()) return '{"purged":0,"scanned":0}';
    try { return window.bridge.purge_missing_files(); } catch (_) { return '{"purged":0,"scanned":0}'; }
}

export function getAlbumArtSetting() {
    if (!isReady()) return 'false';
    try { return window.bridge.get_album_art_setting(); } catch (_) { return 'false'; }
}

export function setAlbumArtSetting(alongside) {
    if (!isReady()) return;
    try { window.bridge.set_album_art_setting(String(alongside)); } catch (_) {}
}

export function getAlbumArtCustomPath() {
    if (!isReady()) return '';
    try { return window.bridge.get_album_art_custom_path(); } catch (_) { return ''; }
}

export function setAlbumArtCustomPath(path) {
    if (!isReady()) return;
    try { window.bridge.set_album_art_custom_path(path); } catch (_) {}
}

export function writeMetadataToFiles(mode) {
    if (!isReady()) return;
    try { window.bridge.write_metadata_to_files(mode); } catch (_) {}
}

export function probeFileTags(filePath) {
    if (!isReady()) return '{}';
    try { return window.bridge.probe_file_tags(filePath); } catch (_) { return '{}'; }
}

export function writeSongMetadataToFile(songId, mode) {
    if (!isReady()) return false;
    try { return window.bridge.write_song_metadata_to_file(songId, mode || 'missing'); } catch (_) { return false; }
}

export function writeSongCoverToFile(songId, coverPath) {
    if (!isReady()) return false;
    try { return window.bridge.write_song_cover_to_file(songId, coverPath); } catch (_) { return false; }
}

export function resolveCoverConflict(dirPath, choice) {
    if (!isReady()) return;
    try { window.bridge.resolve_cover_conflict(dirPath, choice); } catch (_) {}
}

export function searchCoverArt(songId) {
    if (!isReady()) return '[]';
    try { return window.bridge.search_cover_art(songId); } catch (_) { return '[]'; }
}

export function searchImages(query) {
    if (!isReady()) return '[]';
    try { return window.bridge.search_images(query); } catch (_) { return '[]'; }
}

export function downloadCoverForSong(songId, url, applyToAlbum) {
    if (!isReady()) return '';
    try { return window.bridge.download_cover_for_song(songId, url, !!applyToAlbum); } catch (_) { return ''; }
}

export function downloadCoverToDisk(songId, url) {
    if (!isReady()) return '';
    try { return window.bridge.download_cover_to_disk(songId, url); } catch (_) { return ''; }
}

export function pickCoverLocal(songId) {
    if (!isReady()) return '';
    try { return window.bridge.pick_cover_local(songId); } catch (_) { return ''; }
}

export function writeFileMetadata(filePath, metaJson, mode = 'all', coverPath = '') {
    if (!isReady()) return false;
    try { return window.bridge.write_file_metadata(filePath, metaJson, mode, coverPath); } catch (_) { return false; }
}

export function stageCoverSource(source) {
    if (!isReady()) return '';
    try { return window.bridge.stage_cover_source(source); } catch (_) { return ''; }
}

export function pickCoverSource() {
    if (!isReady()) return '';
    try { return window.bridge.pick_cover_source(); } catch (_) { return ''; }
}

export function takeNativeDrops() {
    if (!isReady()) return '[]';
    try { return window.bridge.take_native_drops(); } catch (_) { return '[]'; }
}

export function updateAlbumMetadata(songId, fieldsJson) {
    if (!isReady()) return 0;
    try { return window.bridge.update_album_metadata(songId, fieldsJson); } catch (_) { return 0; }
}

export function getAlbumSongCount(songId) {
    if (!isReady()) return 0;
    try { return window.bridge.get_album_song_count(songId); } catch (_) { return 0; }
}

export function writeAlbumMetadataToFiles(songId, mode) {
    if (!isReady()) return false;
    try { return window.bridge.write_album_metadata_to_files(songId, mode || 'missing'); } catch (_) { return false; }
}

export function startAlbumWrite(songId, mode) {
    if (!isReady()) return 0;
    try { return window.bridge.start_album_write(songId, mode || 'missing'); } catch (_) { return 0; }
}

export function getAlbumWriteState() {
    if (!isReady()) return '{"running":false,"current":0,"total":0,"result":null}';
    try { return window.bridge.get_album_write_state(); } catch (_) { return '{"running":false,"current":0,"total":0,"result":null}'; }
}

export function writeAlbumCoverToFiles(songId, coverPath) {
    if (!isReady()) return false;
    try { return window.bridge.write_album_cover_to_files(songId, coverPath); } catch (_) { return false; }
}

export function getArtists() {
    if (!isReady()) return '[]';
    try { return window.bridge.get_artists(); } catch (_) { return '[]'; }
}

export function getArtistsWithMissing(includeBpm) {
    if (!isReady()) return '[]';
    try { return window.bridge.get_artists_with_missing_metadata(!!includeBpm); } catch (_) { return '[]'; }
}

export function getSongsByAlbum(albumName) {
    if (!isReady()) return '[]';
    try { return window.bridge.get_songs_by_album(albumName); } catch (_) { return '[]'; }
}

export function getAlbumsByArtist(artist) {
    if (!isReady()) return '[]';
    try { return window.bridge.get_albums_by_artist(artist); } catch (_) { return '[]'; }
}

export function getAlbumsByArtistMissing(artist, includeBpm) {
    if (!isReady()) return '[]';
    try { return window.bridge.get_albums_by_artist_with_missing_metadata(artist, !!includeBpm); } catch (_) { return '[]'; }
}

export function getAlbumMetadata(album) {
    if (!isReady()) return '{}';
    try { return window.bridge.get_album_metadata(album); } catch (_) { return '{}'; }
}

export function getAlbumArtistCount(album) {
    if (!isReady()) return 0;
    try { return window.bridge.get_album_artist_count(album); } catch (_) { return 0; }
}

export function getArtistBio(artistName) {
    if (!isReady()) return '{}';
    try { return window.bridge.get_artist_bio(artistName); } catch (_) { return '{}'; }
}

export function getArtistImage(artistName) {
    if (!isReady()) return '{}';
    try { return window.bridge.get_artist_image(artistName); } catch (_) { return '{}'; }
}

export function getTopSongsByArtist(artistName, limit = 5) {
    if (!isReady()) return '[]';
    try { return window.bridge.get_top_songs_by_artist(artistName, limit); } catch (_) { return '[]'; }
}

export function setArtistData(artistName, imageUrl = '', bio = '') {
    if (!isReady()) return '{}';
    try { return window.bridge.set_artist_data(JSON.stringify({
        artist_name: artistName,
        image_url: imageUrl || '',
        bio: bio || '',
    })); } catch (_) { return '{}'; }
}

export function wikipediaSearch(query, lang = 'en') {
    if (!isReady()) return '[]';
    try { return window.bridge.wikipedia_search(query, lang); } catch (_) { return '[]'; }
}

export async function clipboardReadText() {
    if (!isReady()) return '';
    try { return await window.bridge.clipboard_read_text(); } catch (_) { return ''; }
}

export function clipboardWriteText(text) {
    if (!isReady()) return;
    try { window.bridge.clipboard_write_text(String(text ?? '')); } catch (_) {}
}

export function pickArtistImage() {
    if (!isReady()) return '';
    try { return window.bridge.pick_artist_image(); } catch (_) { return ''; }
}

// ── Audio Playback ──
export function loadAudio(filePath, autoPlay = true, editorMode = false) {
    if (!isReady()) return;
    window.bridge.load_audio(filePath, autoPlay, editorMode);
}

export function loadAudioChapter(filePath, autoPlay = true, editorMode = false, chapterStartMs = -1) {
    if (!isReady()) return;
    window.bridge.load_audio_chapter(filePath, autoPlay, editorMode, chapterStartMs);
}

export function preloadStandby(filePath) {
    if (!isReady() || !filePath) return;
    window.bridge.preload_standby(filePath);
}

export function play() {
    if (!isReady()) return;
    window.bridge.play();
}

export function getCdBurnDirs() {
    if (!isReady() || !window.bridge.get_cd_burn_dirs) return '{}';
    return window.bridge.get_cd_burn_dirs();
}

export function getCpuCount() {
    if (!isReady() || !window.bridge.get_cpu_count) return 0;
    return window.bridge.get_cpu_count();
}

export function setEditorMode(enabled, filePath = "") {
    if (!isReady()) return;
    window.bridge.set_editor_mode(!!enabled, filePath || "");
}

export function pause() {
    if (!isReady()) return;
    window.bridge.pause();
}

export function stop() {
    if (!isReady()) return;
    window.bridge.stop();
}

export function setVolume(volume) {
    if (!isReady()) return;
    window.bridge.set_volume(volume);
}

export function setSpeed(speed) {
    if (!isReady()) return;
    window.bridge.set_speed(speed);
}

export function setCrossfadeSeconds(seconds) {
    if (!isReady()) return;
    window.bridge.set_crossfade_seconds(seconds);
}

// ── Sleep / Wake alarms ──

export async function getAlarms() {
    if (!isReady()) return '{"sleep": [], "wake": []}';
    try { return await window.bridge.get_alarms() || '{"sleep": [], "wake": []}'; } catch (_) { return '{"sleep": [], "wake": []}'; }
}

export function upsertAlarm(kind, entry) {
    if (!isReady()) return;
    window.bridge.upsert_alarm(kind, JSON.stringify(entry));
}

export function setAlarmArmed(kind, id, armed) {
    if (!isReady()) return;
    window.bridge.set_alarm_armed(kind, id, armed);
}

export function deleteAlarm(kind, id) {
    if (!isReady()) return;
    window.bridge.delete_alarm(kind, id);
}

export function dismissWakeAlarm(action) {
    if (!isReady()) return;
    window.bridge.dismiss_wake_alarm(action || 'dismiss');
}

export function previewWake(sourceType, sourceData, volume, fadeMs, loop) {
    if (!isReady()) return;
    window.bridge.preview_wake(sourceType, sourceData || '', volume || 0.5, fadeMs || 0, !!loop);
}

export function setWakePreviewVolume(volume) {
    if (!isReady()) return;
    window.bridge.set_wake_preview_volume(volume || 0);
}

export function stopWakePreview() {
    if (!isReady()) return;
    window.bridge.stop_wake_preview();
}

let _wakeFiredCbs = [];
let _wakeFiredWired = false;
function wireWakeFired() {
    if (_wakeFiredWired || !isReady()) return;
    _wakeFiredWired = true;
    window.bridge.player_event.connect((name, payload) => {
        if (name !== 'wake_fired') return;
        const entry = payload && payload.entry;
        _wakeFiredCbs.forEach(fn => { try { fn(entry); } catch (_) {} });
    });
}
export function onWakeFired(cb) {
    _wakeFiredCbs.push(cb);
    wireWakeFired();
}

let _alarmsChangedCbs = [];
let _alarmsChangedWired = false;
function wireAlarmsChanged() {
    if (_alarmsChangedWired || !isReady()) return;
    _alarmsChangedWired = true;
    window.bridge.player_event.connect((name, payload) => {
        if (name !== 'alarms_changed') return;
        _alarmsChangedCbs.forEach(fn => { try { fn(payload); } catch (_) {} });
    });
}
export function onAlarmsChanged(cb) {
    _alarmsChangedCbs.push(cb);
    wireAlarmsChanged();
}

if (typeof document !== 'undefined') {
    document.addEventListener('bridge-ready', () => {
        wireWakeFired();
        wireAlarmsChanged();
        wireCloseWarning();
    });
}

let _closeWarningCbs = [];
let _closeWarningWired = false;
function wireCloseWarning() {
    if (_closeWarningWired || !isReady()) return;
    _closeWarningWired = true;
    window.bridge.player_event.connect((name, payload) => {
        if (name !== 'app_close_warning') return;
        _closeWarningCbs.forEach(fn => { try { fn(payload); } catch (_) {} });
    });
}
export function onAppCloseWarning(cb) {
    _closeWarningCbs.push(cb);
    wireCloseWarning();
}

export function confirmAppClose() {
    if (!isReady()) return;
    window.bridge.confirm_app_close();
}

export function setEditorDirty(dirty) {
    if (!isReady()) return;
    window.bridge.set_editor_dirty(!!dirty);
}

export function getPosition() {
    if (!isReady()) return 0;
    const v = window.bridge.get_position();
    return (v != null && !isNaN(v)) ? v : 0;
}

export function getDuration() {
    if (!isReady()) return 0;
    const v = window.bridge.get_duration();
    return (v != null && !isNaN(v)) ? v : 0;
}

export function isPaused() {
    if (!isReady()) return true;
    const v = window.bridge.is_paused();
    return v != null ? v : true;
}

export function seek(positionMs) {
    if (!isReady()) return;
    if (positionMs == null || isNaN(positionMs)) return;
    window.bridge.seek(Math.round(positionMs));
}

export function getMediaTitle() {
    if (!isReady()) return '';
    return window.bridge.get_media_title() || '';
}

export function getBackupInfo() {
    if (!isReady()) return '{}';
    return window.bridge.get_backup_info() || '{}';
}

export function getBackupDetails() {
    if (!isReady()) return '[]';
    return window.bridge.get_backup_details() || '[]';
}

export function restoreBackup(slot) {
    if (!isReady()) return '{}';
    return window.bridge.restore_backup(String(slot)) || '{}';
}

export function createBackupNow() {
    if (!isReady()) return '{}';
    return window.bridge.create_backup_now() || '{}';
}

export function saveKnownGood() {
    if (!isReady()) return '{}';
    return window.bridge.save_known_good() || '{}';
}

export function onAppBackupDone(cb) {
    if (!isReady() || !window.bridge.app_backup_done) return () => {};
    window.bridge.app_backup_done.connect(cb);
    return () => {
        try { window.bridge.app_backup_done.disconnect(cb); } catch (_) {}
    };
}

export function setEq(gains) {
    if (!isReady()) return '{}';
    return window.bridge.set_eq(JSON.stringify(gains)) || '{}';
}

export function setEqEnabled(enabled) {
    if (!isReady()) return '{}';
    return window.bridge.set_eq_enabled(enabled) || '{}';
}

export function getEqEnabled() {
    if (!isReady()) return 'false';
    return window.bridge.get_eq_enabled() || 'false';
}

export function clearEq() {
    if (!isReady()) return '{}';
    return window.bridge.clear_eq() || '{}';
}

export function getEqGains() {
    if (!isReady()) return '[0,0,0,0,0,0,0,0,0,0]';
    return window.bridge.get_eq_gains() || '[0,0,0,0,0,0,0,0,0,0]';
}

export function getCustomEqPresets() {
    if (!isReady()) return '{}';
    return window.bridge.get_custom_eq_presets() || '{}';
}

export function saveCustomEqPresets(presets) {
    if (!isReady()) return '{}';
    return window.bridge.save_custom_eq_presets(JSON.stringify(presets)) || '{}';
}

export async function wikipediaExtract(title, lang = 'en') {
    if (!isReady()) return 'null';
    try { return await window.bridge.wikipedia_extract(title, lang); } catch (_) { return 'null'; }
}

export async function saveWikiDescription(bookId, text, url) {
    if (!isReady()) return;
    try { await window.bridge.save_wiki_description(bookId, text, url); } catch (_) {}
}

export async function fetchAudiobookCover(bookId) {
    if (!isReady()) return '';
    try { return await window.bridge.fetch_audiobook_cover(bookId); } catch (_) { return ''; }
}

export async function getPlaybackPosition(filePath) {
    if (!isReady()) return '0';
    try { return await window.bridge.get_playback_position(filePath); } catch (_) { return '0'; }
}

export async function saveChapterProgress(audiobookId, chapterNum, positionMs, completed) {
    if (!isReady()) return;
    try { await window.bridge.save_chapter_progress(audiobookId, chapterNum, positionMs, !!completed); } catch (_) {}
}

export async function setAudiobookSpeed(speed) {
    if (!isReady()) return;
    try { await window.bridge.set_audiobook_speed(speed); } catch (_) {}
}

export async function getAudiobookSpeed() {
    if (!isReady()) return '1';
    try { return await window.bridge.get_audiobook_speed(); } catch (_) { return '1'; }
}

// ── Audiobook mpv control ──

export async function startAudiobookMode() {
    if (!isReady()) return;
    try { await window.bridge.start_audiobook_mode(); } catch (_) {}
}

export async function stopAudiobookMode() {
    if (!isReady()) return;
    try { await window.bridge.stop_audiobook_mode(); } catch (_) {}
}

export async function audiobookLoad(filePath, startMs = 0) {
    if (!isReady()) return;
    try { await window.bridge.audiobook_load(filePath, startMs); } catch (_) {}
}

export async function audiobookPlay() {
    if (!isReady()) return;
    try { await window.bridge.audiobook_play(); } catch (_) {}
}

export async function audiobookPause() {
    if (!isReady()) return;
    try { await window.bridge.audiobook_pause(); } catch (_) {}
}

export async function audiobookSeek(positionMs) {
    if (!isReady()) return;
    try { await window.bridge.audiobook_seek(positionMs); } catch (_) {}
}

export async function audiobookSetSpeed(speed) {
    if (!isReady()) return;
    try { await window.bridge.audiobook_set_speed(speed); } catch (_) {}
}

export async function audiobookSetVolume(volume) {
    if (!isReady()) return;
    try { await window.bridge.audiobook_set_volume(volume); } catch (_) {}
}

export async function getAudiobookVolume() {
    if (!isReady()) return '0.5';
    try { return (await window.bridge.get_audiobook_volume()) || '0.5'; } catch (_) { return '0.5'; }
}

export async function resumeMusic() {
    if (!isReady()) return;
    try { await window.bridge.resume_music(); } catch (_) {}
}

export async function pauseMusic() {
    if (!isReady()) return;
    try { await window.bridge.pause_music(); } catch (_) {}
}

export async function getBookInfo(bookPath) {
    if (!isReady()) return 'null';
    try { return await window.bridge.get_book_info(bookPath); } catch (_) { return 'null'; }
}

export async function getBookText(bookPath) {
    if (!isReady()) return '[]';
    try { return await window.bridge.get_book_text(bookPath); } catch (_) { return '[]'; }
}

export async function getBookForAudiobook(audiobookId, fileIndex = 0) {
    if (!isReady()) return '';
    try { return await window.bridge.get_book_for_audiobook(audiobookId, fileIndex); } catch (_) { return ''; }
}

export async function startBookConversion(bookId, sourcePath, fileIndex = 0) {
    if (!isReady()) return;
    try { await window.bridge.start_book_conversion(bookId, sourcePath, fileIndex); } catch (_) {}
}

export async function startBookConversionPriority(bookId, sourcePath, fileIndex = 0) {
    if (!isReady()) return;
    try { await window.bridge.start_book_conversion_priority(bookId, sourcePath, fileIndex); } catch (_) {}
}

export async function getBookEpubPath(bookId, fileIndex = 0) {
    if (!isReady()) return '';
    try { return await window.bridge.get_book_html_path(bookId, fileIndex); } catch (_) { return ''; }
}

export async function pickBookFile() {
    if (!isReady()) return '';
    try { return await window.bridge.pick_book_file(); } catch (_) { return ''; }
}

export async function isBookCacheValid(bookId, sourcePath, fileIndex = 0) {
    if (!isReady()) return false;
    try { return await window.bridge.is_book_cache_valid(bookId, sourcePath, fileIndex); } catch (_) { return false; }
}

export async function getBookConversionStatus(bookId, fileIndex = 0) {
    if (!isReady()) return 'none';
    try { return await window.bridge.get_book_conversion_status(bookId, fileIndex); } catch (_) { return 'none'; }
}

export async function listBookFiles(folderPath) {
    if (!isReady()) return [];
    try {
        const raw = await window.bridge.list_book_files(folderPath);
        return JSON.parse(raw || '[]');
    } catch (_) { return []; }
}

export function openExternalUrl(url) {
    if (!isReady()) return;
    try { window.bridge.open_external_url(url); } catch (_) {}
}

export function revealInFileManager(filePath) {
    if (!isReady()) return;
    try { window.bridge.reveal_in_file_manager(filePath); } catch (_) {}
}

export async function getAudiobookReaderState(bookId) {
    if (!isReady() || !window.bridge.get_audiobook_reader_state) {
        return JSON.stringify({ files: [], files_detected: false, current_path: "", positions: {} });
    }
    try { return String(await window.bridge.get_audiobook_reader_state(bookId)); }
    catch (_) { return JSON.stringify({ files: [], files_detected: false, current_path: "", positions: {} }); }
}

export function saveAudiobookReaderState(bookId, stateJson) {
    if (!isReady() || !window.bridge.save_audiobook_reader_state) return;
    window.bridge.save_audiobook_reader_state(bookId, stateJson || '{}');
}

export async function getBookPageCache(bookId, fileIndex = 0) {
    if (!isReady()) return '';
    try { return await window.bridge.get_book_page_cache(bookId, fileIndex); } catch (_) { return ''; }
}

export async function saveBookPageCache(bookId, dataJson, fileIndex = 0) {
    if (!isReady()) return;
    try { await window.bridge.save_book_page_cache(bookId, dataJson, fileIndex); } catch (_) {}
}

export async function invalidateBookPageCache(bookId, fileIndex = 0) {
    if (!isReady()) return;
    try { await window.bridge.invalidate_book_page_cache(bookId, fileIndex); } catch (_) {}
}

export async function saveBookmark(audiobookId, fileIndex, paraId, name, notes, sortOrder) {
    if (!isReady()) return 0;
    try { return await window.bridge.save_bookmark(audiobookId, fileIndex, paraId, name || '', notes || '', sortOrder || 0); } catch (_) { return 0; }
}

export async function getBookmarks(audiobookId, fileIndex) {
    if (!isReady()) return [];
    try {
        const raw = await window.bridge.get_bookmarks(audiobookId, fileIndex);
        return JSON.parse(raw || '[]');
    } catch (_) { return []; }
}

export async function updateBookmarkNotes(bookmarkId, name, notes) {
    if (!isReady()) return;
    try { await window.bridge.update_bookmark_notes(bookmarkId, name || '', notes || ''); } catch (_) {}
}

export async function deleteBookmark(bookmarkId) {
    if (!isReady()) return;
    try { await window.bridge.delete_bookmark(bookmarkId); } catch (_) {}
}

// ── Internet Radio ──

export async function playRadioStation(url, stationName) {
    if (!isReady()) return false;
    try { return await window.bridge.play_radio_station(url, stationName); } catch (_) { return false; }
}

export async function stopRadioStation() {
    if (!isReady()) return false;
    try { return await window.bridge.stop_radio_station(); } catch (_) { return false; }
}

export async function pauseRadio() {
    if (!isReady()) return false;
    try { return await window.bridge.pause_radio(); } catch (_) { return false; }
}

export async function resumeRadio() {
    if (!isReady()) return false;
    try { return await window.bridge.resume_radio(); } catch (_) { return false; }
}

export async function seekRadio(positionMs) {
    if (!isReady()) return false;
    try { return await window.bridge.seek_radio(positionMs); } catch (_) { return false; }
}

export async function getRadioFavorites() {
    if (!isReady() || !window.bridge.get_radio_favorites) return '[]';
    try { return String(await window.bridge.get_radio_favorites()) || '[]'; }
    catch (_) { return '[]'; }
}

export function saveRadioFavorites(data) {
    if (!isReady() || !window.bridge.save_radio_favorites) return;
    window.bridge.save_radio_favorites(data || '[]');
}

export async function getRadioMetadata() {
    if (!isReady()) return '{"station_name":"","song":"","artist":"","bitrate":0}';
    try { return await window.bridge.get_radio_metadata() || '{"station_name":"","song":"","artist":"","bitrate":0}'; } catch (_) { return '{"station_name":"","song":"","artist":"","bitrate":0}'; }
}

export function searchRadioStations(query, limit) {
    if (!isReady()) return Promise.resolve('[]');
    const fetchId = Math.random().toString(36).slice(2) + Date.now().toString(36);
    return new Promise((resolve) => {
        _pendingRadioFetches.set(fetchId, resolve);
        window.bridge.search_radio_stations(query || '', limit || 50, fetchId);
    });
}

export async function checkRadioReachable() {
    if (!isReady()) return '0';
    try { return await window.bridge.check_radio_reachable(); } catch (_) { return '0'; }
}

export async function cacheRadioFavicon(url) {
    if (!isReady() || !url) return '';
    try { return await window.bridge.cache_radio_favicon(url); } catch (_) { return ''; }
}

export async function needsRadioRefresh() {
    if (!isReady()) return '0';
    try { return String(await window.bridge.needs_radio_refresh()) || '0'; }
    catch (_) { return '0'; }
}

export function refreshRadioStations() {
    if (!isReady()) return;
    window.bridge.refresh_radio_stations();
}

export async function searchCachedRadioStations(query, genre, country) {
    if (!isReady()) return '[]';
    try { return await window.bridge.search_cached_radio_stations(query || '', genre || '', country || ''); }
    catch (_) { return '[]'; }
}

export async function getRadioGenres() {
    if (!isReady()) return '[]';
    try { return await window.bridge.get_radio_genres(); } catch (_) { return '[]'; }
}

export function warmRadioCache() {
    if (!isReady()) return;
    window.bridge.warm_radio_cache();
}

export function onRadioCacheDone(cb) {
    if (isReady() && window.bridge.radio_cache_done) window.bridge.radio_cache_done.connect(cb);
}

export function onRadioWarmDone(cb) {
    if (isReady() && window.bridge.radio_warm_done) window.bridge.radio_warm_done.connect(cb);
}

export function clearRadioFaviconFailures() {
    if (!isReady()) return;
    window.bridge.clear_radio_favicon_failures();
}

export function onFaviconCached(cb) {
    if (!isReady() || !window.bridge.favicon_cached) return;
    window.bridge.favicon_cached.connect(cb);
}

export async function getRadioCountries() {
    if (!isReady()) return '[]';
    try { return await window.bridge.get_radio_countries() || '[]'; } catch (_) { return '[]'; }
}

export async function saveRadioStations(data) {
    if (!isReady()) return false;
    try { return await window.bridge.save_radio_stations(data || '[]') || false; } catch (_) { return false; }
}

export async function loadRadioStations(limit, offset) {
    if (!isReady()) return '';
    try { return await window.bridge.load_radio_stations(limit || 0, offset || 0) || ''; } catch (_) { return ''; }
}
