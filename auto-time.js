import { $ } from './db.js'
import { THEME_KEY, CUSTOM_THEME_KEY } from './theme.js'
import { autoFillWords, joinLyricWords, exportAs } from './parser.js'
import { clampWordOverlaps, sanitizeLines } from './tools.js'
import { S, pushHistory } from './state.js'
import { getBindings } from './keybindings.js'
import * as bridge from './bridge.js'
import * as config from './config.js'
import { closeOnOutsideClick } from './src/ui/modal-helpers.js'

// ── Auto-Time (Multi-Backend ASR) State ──
export const AUTO_TIME_MODEL_KEY = 'aria_auto_time_model';
export const AUTO_TIME_LANG_KEY = 'aria_auto_time_lang';

// Save all settings to persistent JSON config via Python bridge
import { getState as getPlayerState } from './src/player-store.js';

export function saveConfig() {
    if (!bridge.isReady()) return;
    // Volume / speed are read from the player store (single source of truth).
    try {
        const ps = getPlayerState();
        config.set('volume', typeof ps.volume !== 'undefined' ? ps.volume : 1.0);
        config.set('playback_speed', typeof ps.speed !== 'undefined' ? ps.speed : 1.0);
    } catch (_) {
        config.set('volume', 1.0);
        config.set('playback_speed', 1.0);
    }
    config.set('keybindings', getBindings());
    bridge.saveConfig(config.getAll());
}
window.saveConfig = saveConfig;
export const ASR_MODELS = {
    'parakeet_0.6B': { label: 'Parakeet 0.6B (25 Languages)', size: '~2.4GB', engine: 'parakeet', languages: ['auto'] },
    'parakeet_1.1B': { label: 'Parakeet 1.1B (English Best)', size: '~4.0GB', engine: 'parakeet', languages: ['en'] },
    'qwen3_0.6B': { label: 'Qwen3 0.6B (Multilingual)', size: '~3.6GB', engine: 'qwen3', languages: ['auto','en','zh','yue','ar','de','fr','es','pt','id','it','ko','ru','th','vi','ja','tr','hi','ms','nl','sv','da','fi','pl','cs','fil','fa','el','ro','hu','mk'] },
    'qwen3_1.7B': { label: 'Qwen3 1.7B (Multilingual Best)', size: '~6.2GB', engine: 'qwen3', languages: ['auto','en','zh','yue','ar','de','fr','es','pt','id','it','ko','ru','th','vi','ja','tr','hi','ms','nl','sv','da','fi','pl','cs','fil','fa','el','ro','hu','mk'] },
    'whisper_small': { label: 'Whisper Small (Recommended CPU)', size: '~460MB', engine: 'whisper', languages: ['auto','af','am','ar','as','az','ba','be','bg','bn','bo','br','bs','ca','cs','cy','da','de','el','en','es','et','eu','fa','fi','fo','fr','gl','gu','ha','haw','he','hi','hr','ht','hu','hy','id','is','it','ja','jw','ka','kk','km','kn','ko','la','lb','ln','lo','lt','lv','mg','mi','mk','ml','mn','mr','ms','mt','my','ne','nl','nn','no','oc','pa','pl','ps','pt','ro','ru','sa','sd','si','sk','sl','sn','so','sq','sr','su','sv','sw','ta','te','tg','th','tk','tl','tr','tt','uk','ur','uz','vi','yi','yo','zh'] },
};
export const LANG_NAMES = {
    'auto': 'Auto-detect', 'en': 'English', 'zh': 'Chinese', 'yue': 'Cantonese',
    'ar': 'Arabic', 'de': 'German', 'fr': 'French', 'es': 'Spanish',
    'pt': 'Portuguese', 'id': 'Indonesian', 'it': 'Italian', 'ko': 'Korean',
    'ru': 'Russian', 'th': 'Thai', 'vi': 'Vietnamese', 'ja': 'Japanese',
    'tr': 'Turkish', 'hi': 'Hindi', 'ms': 'Malay', 'nl': 'Dutch',
    'sv': 'Swedish', 'da': 'Danish', 'fi': 'Finnish', 'pl': 'Polish',
    'cs': 'Czech', 'fil': 'Filipino', 'fa': 'Persian', 'el': 'Greek',
    'ro': 'Romanian', 'hu': 'Hungarian', 'mk': 'Macedonian',
    'af': 'Afrikaans', 'am': 'Amharic', 'as': 'Assamese', 'az': 'Azerbaijani',
    'ba': 'Bashkir', 'be': 'Belarusian', 'bg': 'Bulgarian', 'bn': 'Bengali',
    'bo': 'Tibetan', 'br': 'Breton', 'bs': 'Bosnian', 'ca': 'Catalan',
    'cy': 'Welsh', 'et': 'Estonian', 'eu': 'Basque', 'fo': 'Faroese',
    'gl': 'Galician', 'gu': 'Gujarati', 'ha': 'Hausa', 'haw': 'Hawaiian',
    'he': 'Hebrew', 'hr': 'Croatian', 'ht': 'Haitian Creole', 'hy': 'Armenian',
    'is': 'Icelandic', 'jw': 'Javanese', 'ka': 'Georgian', 'kk': 'Kazakh',
    'km': 'Khmer', 'kn': 'Kannada', 'la': 'Latin', 'lb': 'Luxembourgish',
    'ln': 'Lingala', 'lo': 'Lao', 'lt': 'Lithuanian', 'lv': 'Latvian',
    'mg': 'Malagasy', 'mi': 'Maori', 'ml': 'Malayalam', 'mn': 'Mongolian',
    'mr': 'Marathi', 'mt': 'Maltese', 'my': 'Burmese', 'ne': 'Nepali',
    'nn': 'Norwegian Nynorsk', 'no': 'Norwegian', 'oc': 'Occitan', 'pa': 'Punjabi',
    'ps': 'Pashto', 'sa': 'Sanskrit', 'sd': 'Sindhi', 'si': 'Sinhala',
    'sk': 'Slovak', 'sl': 'Slovenian', 'sn': 'Shona', 'so': 'Somali',
    'sq': 'Albanian', 'sr': 'Serbian', 'su': 'Sundanese', 'sw': 'Swahili',
    'ta': 'Tamil', 'te': 'Telugu', 'tg': 'Tajik', 'tk': 'Turkmen',
    'tl': 'Tagalog', 'tt': 'Tatar', 'uk': 'Ukrainian', 'ur': 'Urdu',
    'uz': 'Uzbek', 'yi': 'Yiddish', 'yo': 'Yoruba',
};
export let whisperPipeline = null;
export let whisperModelCached = false;
export let whisperActiveModelKey = null;
let _elapsedInterval = null;
let _elapsedStart = 0;

export function startElapsedTimer() {
    _elapsedStart = Date.now();
    if (_elapsedInterval) clearInterval(_elapsedInterval);
    _elapsedInterval = setInterval(function() {
        var el = $('auto-time-elapsed');
        if (el) {
            var secs = Math.floor((Date.now() - _elapsedStart) / 1000);
            var m = Math.floor(secs / 60);
            var s = secs % 60;
            el.textContent = 'Elapsed: ' + m + ':' + String(s).padStart(2, '0');
        }
    }, 1000);
}

export function stopElapsedTimer() {
    if (_elapsedInterval) { clearInterval(_elapsedInterval); _elapsedInterval = null; }
}

export function getWhisperModelKey() {
    return config.get(AUTO_TIME_MODEL_KEY);
}
export function setWhisperModelKey(key) {
    config.set(AUTO_TIME_MODEL_KEY, key);
    saveConfig();
}
export function getDemucsModelKey() {
    return config.get('demucs_model');
}
export function setDemucsModelKey(key) {
    config.set('demucs_model', key);
    saveConfig();
}

export const DEMUCS_MODEL_URL = 'lib/htdemucs_embedded.onnx';
export const DEMUCS_CHUNK = 343980;
export const DEMUCS_SR = 44100;

function showToast(msg) {
    const el = document.createElement('div');
    el.textContent = msg;
    el.className = 'aria-toast';
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2500);
}

// ── Manage Models ──
var _modelDownloadState = {};

export function showManageModelsModal() {
    if (!bridge.isReady()) {
        showToast('Backend not ready. Please wait a moment and try again.');
        return;
    }
    $('manage-models-modal').style.display = 'flex';
    _refreshModelsList();
    if (!window._manageModelsProgressWired) {
        window._manageModelsProgressWired = true;
        bridge.onModelDownloadProgress(function(jsonStr) {
            try {
                var p = JSON.parse(jsonStr);
                _setModelProgress(p.key, p.done, p.total);
            } catch (_) {}
        });
    }
    import('./src/ui/scrollbar.js').then(m => {
        const content = document.getElementById('manage-models-content');
        const wrap = document.getElementById('manage-models-scroll-wrap');
        if (content && wrap) m.applyScrollbar(content, wrap);
    });
}

export function _refreshModelsList() {
    bridge.getModelsStatus(function(jsonStr) {
        try {
            var models = JSON.parse(jsonStr);
            var container = $('manage-models-list');
            container.innerHTML = '';

            var asrModels = models.filter(function(m) { return m.type === 'asr'; });
            var demucsModels = models.filter(function(m) { return m.type === 'demucs' || m.type === 'roformer'; });
            var translationModels = models.filter(function(m) { return m.type === 'translation'; });

            // ASR section
            var asrHeader = document.createElement('div');
            asrHeader.style.cssText = 'font-size: calc(11px + var(--font-offset)); font-weight:600; color:var(--accent); text-transform:uppercase; letter-spacing:0.5px; margin-bottom:8px; margin-top:4px;';
            asrHeader.textContent = 'Transcription Models';
            container.appendChild(asrHeader);

            asrModels.forEach(function(m) {
                container.appendChild(_createModelRow(m));
            });

            // Demucs section
            var demucsHeader = document.createElement('div');
            demucsHeader.style.cssText = 'font-size: calc(11px + var(--font-offset)); font-weight:600; color:var(--accent); text-transform:uppercase; letter-spacing:0.5px; margin-top:16px; margin-bottom:8px;';
            demucsHeader.textContent = 'Vocal Separation Models';
            container.appendChild(demucsHeader);

            demucsModels.forEach(function(m) {
                container.appendChild(_createModelRow(m));
            });

            // Translation section
            if (translationModels.length) {
                var transHeader = document.createElement('div');
                transHeader.style.cssText = 'font-size: calc(11px + var(--font-offset)); font-weight:600; color:var(--accent); text-transform:uppercase; letter-spacing:0.5px; margin-top:16px; margin-bottom:8px;';
                transHeader.textContent = 'Translation Models';
                container.appendChild(transHeader);

                translationModels.forEach(function(m) {
                    container.appendChild(_createModelRow(m));
                });
            }

        } catch (e) {
            console.error('Failed to load models status:', e);
        }
    });
}

function _setModelProgress(key, done, total) {
    var st = _modelDownloadState[key];
    if (!st) st = _modelDownloadState[key] = { active: true };
    st.active = true;
    st.done = done;
    st.total = total;

    var row = $('model-row-' + key);
    if (!row) return;
    var bar = row.querySelector('.model-dl-bar');
    var fill = row.querySelector('.model-dl-fill');
    if (!bar || !fill) return;
    bar.style.display = 'block';
    var pct = total > 0 ? Math.max(0, Math.min(100, Math.round(done * 100 / total))) : 0;
    fill.style.width = pct + '%';

    var btn = row.querySelector('button');
    if (btn) {
        btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
        btn.style.color = 'var(--text-muted)';
        btn.title = 'Downloading\u2026';
        btn.onclick = null;
    }
    var sizeLine = row.querySelector('[data-role="model-size"]');
    if (sizeLine) {
        sizeLine.textContent = (sizeLine.dataset.base || '') +
            '  \u2022  Downloading\u2026 ' + pct + '%';
    }
}

export function _createModelRow(model) {
    var row = document.createElement('div');
    row.style.cssText = 'padding:10px 0; border-bottom:1px solid var(--border);';
    row.id = 'model-row-' + model.key;
    var dlState = _modelDownloadState[model.key];

    var top = document.createElement('div');
    top.style.cssText = 'display:flex; justify-content:space-between; align-items:center;';

    var info = document.createElement('div');
    info.style.cssText = 'flex:1; min-width:0;';

    var label = document.createElement('div');
    label.style.cssText = 'font-weight:600; font-size: calc(13px + var(--font-offset)); color:var(--text-main);';
    label.textContent = model.label;
    info.appendChild(label);

    var sizeLine = document.createElement('div');
    sizeLine.style.cssText = 'font-size: calc(11px + var(--font-offset)); color:var(--text-muted); margin-top:2px;';
    sizeLine.dataset.role = 'model-size';
    sizeLine.dataset.base = model.size;
    var dlPct = (dlState && dlState.total > 0)
        ? Math.max(0, Math.min(100, Math.round(dlState.done * 100 / dlState.total))) : 0;
    sizeLine.textContent = (dlState && dlState.active)
        ? model.size + '  \u2022  Downloading\u2026 ' + dlPct + '%'
        : model.size + (model.cached ? '  \u2022  Cached' : '');
    info.appendChild(sizeLine);

    top.appendChild(info);

    var btn = document.createElement('button');
    btn.className = 'icon-btn';
    btn.style.cssText = 'width:32px; height:32px; display:flex; align-items:center; justify-content:center; border-radius:4px; flex-shrink:0;';

    if (dlState && dlState.active) {
        btn.style.color = 'var(--text-muted)';
        btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
        btn.title = 'Downloading\u2026';
        btn.onclick = null;
    } else if (model.cached) {
        btn.style.color = '#ff4d4f';
        btn.innerHTML = '<i class="fas fa-trash"></i>';
        btn.title = 'Delete from disk';
        btn.onclick = function() {
            if (btn.dataset.confirmed === 'true') {
                manageModelDelete(model.key, btn);
            } else {
                btn.dataset.confirmed = 'true';
                btn.innerHTML = 'Delete?';
                btn.style.fontSize = '10px';
                btn.style.fontWeight = '700';
                btn.style.color = '#e74c3c';
                setTimeout(() => {
                    btn.dataset.confirmed = 'false';
                    btn.innerHTML = '<i class="fas fa-trash"></i>';
                    btn.style.fontSize = '';
                    btn.style.fontWeight = '';
                    btn.style.color = '#ff4d4f';
                }, 3000);
            }
        };
    } else {
        btn.style.color = 'var(--accent)';
        btn.innerHTML = '<i class="fas fa-download"></i>';
        btn.title = 'Download';
        btn.onclick = function() { manageModelDownload(model.key); };
    }

    top.appendChild(btn);
    row.appendChild(top);

    var bar = document.createElement('div');
    bar.className = 'model-dl-bar';
    bar.style.cssText = 'display:none; height:3px; margin-top:8px; background:var(--bg-panel); border-radius:2px; overflow:hidden;';
    var fill = document.createElement('div');
    fill.className = 'model-dl-fill';
    fill.style.cssText = 'height:100%; width:0%; background:var(--accent); transition:width 0.2s ease;';
    bar.appendChild(fill);
    if (dlState && dlState.active) {
        bar.style.display = 'block';
        fill.style.width = dlPct + '%';
    }
    row.appendChild(bar);

    return row;
}

export function manageModelDownload(key) {
    if (_modelDownloadState[key] && _modelDownloadState[key].active) return;
    var row = $('model-row-' + key);
    if (!row) return;
    _modelDownloadState[key] = { active: true, done: 0, total: 0 };
    var btn = row.querySelector('button');
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
    btn.style.color = 'var(--text-muted)';
    btn.onclick = null;

    var bar = row.querySelector('.model-dl-bar');
    var fill = row.querySelector('.model-dl-fill');
    if (bar && fill) {
        bar.style.display = 'block';
        fill.style.width = '0%';
    }
    var sizeLine = row.querySelector('[data-role="model-size"]');
    if (sizeLine) {
        sizeLine.textContent = (sizeLine.dataset.base || '') +
            '  \u2022  Downloading\u2026 0%';
    }

    bridge.downloadModel(key, function(jsonStr) {
        delete _modelDownloadState[key];
        try {
            var result = JSON.parse(jsonStr);
            if (result.status === 'ok') {
                _refreshModelsList();
            } else {
                showToast('Download failed: ' + (result.message || 'Unknown error'));
                _refreshModelsList();
            }
        } catch (e) {
            showToast('Download failed: ' + e.message);
            _refreshModelsList();
        }
    });
}

export function manageModelDelete(key) {
    var row = $('model-row-' + key);
    if (!row) return;
    var btn = row.querySelector('button');
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
    btn.style.color = 'var(--text-muted)';
    btn.style.fontSize = '';
    btn.style.fontWeight = '';
    btn.onclick = null;

    bridge.deleteModel(key, function(jsonStr) {
        try {
            var result = JSON.parse(jsonStr);
            if (result.status === 'ok') {
                _refreshModelsList();
            } else {
                showToast('Delete failed: ' + (result.message || 'Unknown error'));
                _refreshModelsList();
            }
        } catch (e) {
            showToast('Delete failed: ' + e.message);
            _refreshModelsList();
        }
    });
}

$('manage-models-close').onclick = function() { $('manage-models-modal').style.display = 'none'; };
closeOnOutsideClick($('manage-models-modal'), () => { $('manage-models-modal').style.display = 'none'; });

// ── Auto-Time (Multi-Backend ASR) Integration ──
export function showAutoTimeModal() {
    console.log('[DBG JS] showAutoTimeModal called  whisperRunning=' + S.whisperRunning + '  _autoTimeProcessing=' + window._autoTimeProcessing);
    if (S.whisperRunning || window._autoTimeProcessing) {
        console.warn('[DBG JS] BLOCKED by guard');
        showToast('Auto-Time is already running. Please wait for it to finish.');
        return;
    }
    if (!S.audioBuffer) {
        showToast('Please load audio first before using Auto-Time.');
        return;
    }
    const modelKey = getWhisperModelKey();
    if (modelKey) {
        $('auto-time-model-select').value = modelKey;
        updateAutoTimeModelInfo();
        updateLanguageDropdown(modelKey);
    } else {
        updateLanguageDropdown('parakeet_0.6B');
    }
    const langKey = config.get(AUTO_TIME_LANG_KEY, '');
    $('auto-time-lang-select').value = langKey;
    $('auto-time-demucs').checked = config.get('demucs_enabled', true);
    const demucsKey = getDemucsModelKey();
    if (demucsKey) {
        $('auto-time-demucs-model').value = demucsKey;
    }
    $('auto-time-separator-row').style.display = $('auto-time-demucs').checked ? 'flex' : 'none';
    // Hide all phases initially
    $('auto-time-setup').style.display = 'none';
    $('auto-time-consent').style.display = 'none';
    $('auto-time-running').style.display = 'none';
    $('auto-time-result').style.display = 'none';
    $('auto-time-dl-progress').style.display = 'none';
    $('auto-time-setup-progress').style.display = 'none';
    if (typeof window.clearDebugLog === 'function') window.clearDebugLog();
    _updateRunButton();
    $('auto-time-modal').style.display = 'flex';

    // Wire debug_log to panel whenever modal opens
    if (bridge.isReady() && !window._debugLogWired) {
        bridge.onDebugLog(function(msg) { if (typeof window.appendDebugLog === 'function') window.appendDebugLog(msg); });
        window._debugLogWired = true;
    }

    // If bridge is available, check if setup is needed
    if (bridge.isReady()) {
        _checkAutoTimeSetup();
    } else {
        // No bridge yet - show consent directly (browser/WASM mode)
        // Will switch to bridge path when/if bridge becomes ready
        $('auto-time-consent').style.display = 'block';
    }
}

// When the bridge finally becomes ready after modal is already open,
// re-check so we switch from WASM to bridge path
document.addEventListener('bridge-ready', function() {
    var modal = $('auto-time-modal');
    console.log('[DBG JS] bridge-ready fired  modal_visible=' + (modal && modal.style.display === 'flex') +  '  bridgeReady=' + bridge.isReady());
    if (modal && modal.style.display === 'flex' && bridge.isReady()) {
        console.log('[Bridge] Bridge ready while modal open - switching to Python backend');
        _checkAutoTimeSetup();
    }
});

export function _checkAutoTimeSetup() {
    console.log('[DBG JS] _checkAutoTimeSetup called  whisperRunning=' + S.whisperRunning + '  _autoTimeProcessing=' + window._autoTimeProcessing);
    bridge.checkSetup(function(jsonStr) {
        try {
            const status = JSON.parse(jsonStr);
            console.log('[Setup]', status);
            // Keep the latest setup snapshot for other consumers (e.g. the
            // VRAM pre-flight in init.js's startAutoTime wrapper).
            window._lastSetupStatus = status;

            // Populate device info
            _updateDeviceInfo(status);

            // Read installed variant flag - set after successful install.
            // Fresh machines have no flag yet, so fall back to the live GPU
            // probe from check_setup; otherwise first-open would wrongly pick
            // CPU defaults on GPU hardware and lock them into config forever.
            var installedVariant = config.get('installed_variant');
            // Self-heal a lost UI cache flag: if the live probe says the stack
            // is installed and matches the GPU, derive the flag from it instead
            // of re-showing "download the dependencies again".
            if (!installedVariant && status.installed && status.matches_gpu) {
                installedVariant = status.variant || status.demucs_device || 'cpu';
                config.set('installed_variant', installedVariant);
                saveConfig();
            }
            // check_setup flattens its response: vendor lives at the top
            // level (gpu_info was never a real key - kept as fallback).
            var probedVendor = status.vendor || (status.gpu_info && status.gpu_info.vendor);
            var probedVariant = status.variant || status.demucs_device || '';
            const isGpu = installedVariant
                ? (installedVariant !== 'cpu' && installedVariant !== 'xpu')
                : (!!probedVendor && probedVendor !== 'none' &&
                   probedVendor !== 'intel' && probedVariant !== 'cpu');
            if (!config.get(AUTO_TIME_MODEL_KEY)) {
                const defaultModel = isGpu ? 'parakeet_1.1B' : 'whisper_small';
                setWhisperModelKey(defaultModel);
                $('auto-time-model-select').value = defaultModel;
                updateAutoTimeModelInfo();
                updateLanguageDropdown(defaultModel);
            }
            if (!config.get('demucs_model')) {
                const defaultDemucs = isGpu ? 'roformer' : 'htdemucs';
                setDemucsModelKey(defaultDemucs);
                $('auto-time-demucs-model').value = defaultDemucs;
            }

            // Check if user just reset and wants to re-choose GPU/CPU
            var forceSetup = config.get('auto_time_force_setup') === true;
            if (forceSetup) {
                // Use `false` (not `undefined`) so the value is preserved
                // through JSON.stringify (which drops undefined keys) and
                // the Python save_config merge (which only updates present
                // keys). Using undefined here meant the flag was never
                // actually cleared, causing the setup modal to show on
                // every app restart.
                config.set('auto_time_force_setup', false);
            }

            if (!forceSetup && installedVariant && status.any_backend_available && status.separation_available && status.matches_gpu) {
                // Everything is ready - show consent with device info
                $('auto-time-consent').style.display = 'block';
                $('auto-time-device-info').style.display = 'block';
                _updateRunButton();
                return;
            }

            // Show setup prompt (Phase 0).
            // Accurate download size for this machine (from check_setup).
            var _dlSizeLabel = status.runtime_size_label || '';
            if (status.installed) {
                // Packages exist - offer to switch variant
                $('auto-time-setup-title').textContent = 'Choose Installation Variant';
                $('auto-time-setup-desc').innerHTML =
                    'Select which variant you\'d like to use:' +
                    '<br><br>' +
                    'Generate word-level timestamps from your audio using speech recognition. ' +
                    'Runs entirely on your hardware. Nothing leaves your computer.' +
                    '<br><br>' +
                    'This will install or reinstall PyTorch with the selected variant.';
            } else {
                $('auto-time-setup-title').textContent = 'Additional Packages Required';
                $('auto-time-setup-desc').innerHTML =
                    'We need to install additional packages to continue.' +
                    '<br><br>' +
                    'Generate word-level timestamps from your audio using speech recognition. ' +
                    'Runs entirely on your hardware. Nothing leaves your computer.' +
                    '<br>' +
                    '<strong>Download size:</strong> ' +
                    (_dlSizeLabel ? _dlSizeLabel + ' for your system' : 'varies by GPU') +
                    '<br><br>' +
                    'This is a one-time download. Would you like to continue?';
            }

            // Store variant for install (auto-detected target: cuda/rocm/cpu).
            window._pendingInstallVariant = status.variant;

            // Single generic button - auto-installs the detected NVIDIA/AMD/CPU
            // torch variant (install_packages detects the GPU server-side).
            var installBtn = $('auto-time-setup-install');
            installBtn.disabled = false;
            installBtn.innerHTML = '<i class="fas fa-download"></i> Download Extra Dependencies';
            installBtn.style.opacity = '';
            installBtn.style.cursor = '';
            installBtn.style.display = '';

            // No-GPU warning (CPU fallback is allowed, just slow).
            var warnEl = $('auto-time-setup-warning');
            if (warnEl) {
                if (status.vendor === 'none') {
                    warnEl.style.display = 'block';
                    warnEl.innerHTML = '<i class="fas fa-exclamation-triangle"></i> No GPU detected. Fallback to CPU may be slow.' +
                        '<br><span style="font-size: calc(11px + var(--font-offset)); opacity:0.85;">' +
                        'If you have a dedicated GPU and it isn\u2019t being detected, please file a bug report on the project\u2019s GitLab.' +
                        '</span>';
                } else if (status.vendor === 'intel') {
                    warnEl.style.display = 'block';
                    warnEl.innerHTML = '<i class="fas fa-exclamation-triangle"></i> Intel integrated GPU detected \u2014 running on CPU.';
                } else {
                    warnEl.style.display = 'none';
                }
            }

            // Size note reflects the actual artifact for this machine.
            var sizeNote = document.getElementById('auto-time-setup-install-size');
            if (sizeNote) {
                sizeNote.textContent =
                    (_dlSizeLabel || (status.vendor === 'none' ? '~1 GB' : 'varies by GPU')) + ' download';
            }

            // Wire up buttons
            $('auto-time-setup-install').onclick = function() {
                console.log('[Setup] Install button clicked, variant:', window._pendingInstallVariant);
                _startInstall(window._pendingInstallVariant);
            };
            $('auto-time-setup-cancel').onclick = function() {
                console.log('[Setup] Cancel button clicked');
                hideAutoTimeModal();
            };

            // Handle install result
            window._autoTimeResultCallback = function(jsonStr2) {
                var result = JSON.parse(jsonStr2);
                if (result.status === 'installed') {
                    console.log('[Setup] Install complete:', result.variant);
                    // Save installed variant flag so next open skips Phase 0
                    config.set('installed_variant', result.variant);
                    saveConfig();
                    // Update device info and show consent
                    _updateDeviceInfo(result);
                    // If user chose a GPU install and their current selections
                    // are still the CPU defaults (e.g., from a recent reset),
                    // upgrade them to the GPU defaults. Only trigger if the
                    // saved selections match the exact CPU defaults - don't
                    // override genuine manual choices.
                    if (result.variant !== 'cpu' && result.variant !== 'xpu') {
                        var currentModel = $('auto-time-model-select').value;
                        // whisper_small included: machines that first opened
                        // the modal before any install completed got whisper
                        // locked in as a false "CPU default".
                        if (currentModel === 'parakeet_0.6B' || currentModel === 'qwen3_0.6B' || currentModel === 'whisper_small') {
                            setWhisperModelKey('parakeet_1.1B');
                            $('auto-time-model-select').value = 'parakeet_1.1B';
                            updateAutoTimeModelInfo();
                            updateLanguageDropdown('parakeet_1.1B');
                        }
                        var currentDemucs = $('auto-time-demucs-model').value;
                        if (currentDemucs === 'htdemucs') {
                            setDemucsModelKey('roformer');
                            $('auto-time-demucs-model').value = 'roformer';
                        }
                    }
                    // If user chose CPU install, override to CPU-aware defaults
                    // (only if current selection is still the GPU default - don't override manual choices)
                    if (result.variant === 'cpu' || result.variant === 'xpu') {
                        var currentModel = $('auto-time-model-select').value;
                        if (currentModel === 'parakeet_1.1B') {
                            setWhisperModelKey('whisper_small');
                            $('auto-time-model-select').value = 'whisper_small';
                            updateAutoTimeModelInfo();
                            updateLanguageDropdown('whisper_small');
                        }
                        var currentDemucs = $('auto-time-demucs-model').value;
                        if (currentDemucs === 'roformer') {
                            setDemucsModelKey('htdemucs');
                            $('auto-time-demucs-model').value = 'htdemucs';
                        }
                    }
                    $('auto-time-setup').style.display = 'none';
                    $('auto-time-consent').style.display = 'block';
                    $('auto-time-device-info').style.display = 'block';
                    _updateRunButton();
                    if ($('auto-time-minimized').style.display !== 'none') restoreAutoTimeModal();
                }
            };

            // Show Phase 0
            $('auto-time-setup').style.display = 'block';
        } catch (e) {
            console.error('[Setup] check_setup failed:', e);
            // Fall back to consent
            $('auto-time-consent').style.display = 'block';
        }
    });
}

export function _updateRunButton() {
    var modelKey = $('auto-time-model-select').value;
    if (bridge.isReady()) {
        bridge.checkModelCache(modelKey, function(jsonStr) {
            try {
                var result = JSON.parse(jsonStr);
                if (result.cached) {
                    $('auto-time-start').innerHTML = '<i class="fas fa-play"></i> Run';
                } else {
                    $('auto-time-start').innerHTML = '<i class="fas fa-download"></i> Download & Run';
                }
            } catch (e) {
                $('auto-time-start').innerHTML = '<i class="fas fa-download"></i> Download & Run';
            }
        });
    } else {
        $('auto-time-start').innerHTML = '<i class="fas fa-download"></i> Download & Run';
    }
}

export function _updateDeviceInfo(status) {
    var installedVariant = config.get('installed_variant');
    var variant = installedVariant || status.variant || status.demucs_device || 'cpu';
    var gpuName = status.gpu_name || 'Unknown';
    var backend = variant.toUpperCase();
    if (backend.includes('ROCM')) backend = 'ROCm';
    else if (backend.includes('CUDA')) backend = 'CUDA';
    else if (backend.includes('XPU')) backend = 'XPU';
    else backend = 'CPU';
    if (backend === 'CPU') {
        $('auto-time-gpu-name').textContent = 'CPU';
    } else {
        $('auto-time-gpu-name').textContent = gpuName + ' · ' + backend;
    }
}

export function _startInstall(variant) {
    console.log('[Setup] _startInstall called with variant:', variant, '| bridge.isReady():', bridge.isReady());

    // Reset UI state for retry
    $('auto-time-setup-progress').style.display = 'none';
    $('auto-time-setup-install').disabled = false;
    $('auto-time-setup-install').style.display = '';
    var _szNote = document.getElementById('auto-time-setup-install-size');
    if (_szNote) _szNote.style.display = '';

    // Actually start install
    $('auto-time-setup-install').disabled = true;
    $('auto-time-setup-install').style.display = 'none';
    if (_szNote) _szNote.style.display = 'none';
    $('auto-time-setup-progress').style.display = 'block';
    $('auto-time-setup-dl-bar').style.width = '0%';
    $('auto-time-setup-dl-text').textContent = 'Starting installation...';
    window._installRunning = true;

    // Wire progress signal. Messages are either:
    //   "[PCT]NN"   -> weighted overall percent (moves the bar)
    //   anything else -> status text (step names / pip lines) for the label
    bridge.onProgress(function(msg) {
        var pctMatch = /^\[PCT\](\d+)/.exec(msg);
        if (pctMatch) {
            var bar = document.getElementById('auto-time-setup-dl-bar');
            if (bar) bar.style.width = pctMatch[1] + '%';
            return;
        }
        var el = document.getElementById('auto-time-setup-dl-text');
        if (el) el.textContent = msg;
    });

    // Wire debug log during install - also console.log
    if (bridge.isReady()) {
        bridge.onDebugLog(function(msg) {
            console.log('[pip]', msg);
            if (typeof window.appendDebugLog === 'function') window.appendDebugLog(msg);
        });
    }

    // Re-enable buttons on any bridge error during install
    if (!window._installErrorConnected) {
        window._installErrorConnected = true;
        bridge.onError(function(msg) {
            console.log('[Setup] Bridge error received:', msg);
            window._installRunning = false;
            $('auto-time-setup-install').disabled = false;
            $('auto-time-setup-install').style.display = '';
            var _szNoteErr = document.getElementById('auto-time-setup-install-size');
            if (_szNoteErr) _szNoteErr.style.display = '';
        });
    }

    console.log('[Setup] Calling bridge.install_packages with variant:', variant);
    bridge.installPackages(variant);
    console.log('[Setup] bridge.install_packages returned (async)');
}

export function updateLanguageDropdown(modelKey) {
    const info = ASR_MODELS[modelKey] || ASR_MODELS['parakeet_0.6B'];
    const langs = info.languages || ['auto'];
    const select = $('auto-time-lang-select');
    const prev = select.value;
    select.innerHTML = '';
    for (const code of langs) {
        const opt = document.createElement('option');
        opt.value = code === 'auto' ? '' : code;
        opt.textContent = LANG_NAMES[code] || code;
        select.appendChild(opt);
    }
    const validValues = [...select.options].map(o => o.value);
    if (validValues.includes(prev)) {
        select.value = prev;
    }
    config.set(AUTO_TIME_LANG_KEY, select.value);
    saveConfig();
}

export function updateAutoTimeModelInfo() {
    const key = $('auto-time-model-select').value;
    const info = ASR_MODELS[key] || ASR_MODELS['parakeet_0.6B'];
    setWhisperModelKey(key);
    $('auto-time-model-name').textContent = info.label;
    $('auto-time-model-size').textContent = '~' + info.size;
    updateLanguageDropdown(key);
    _updateRunButton();
}
$('auto-time-model-select').onchange = updateAutoTimeModelInfo;
$('auto-time-lang-select').onchange = function() { config.set(AUTO_TIME_LANG_KEY, this.value); saveConfig(); };
$('auto-time-demucs').onchange = function() {
    config.set('demucs_enabled', this.checked);
    saveConfig();
    $('auto-time-separator-row').style.display = this.checked ? 'flex' : 'none';
};
$('auto-time-demucs-model').onchange = function() { config.set('demucs_model', this.value); saveConfig(); };

export function hideAutoTimeModal() {
    stopElapsedTimer();
    $('auto-time-modal').style.display = 'none';
    $('auto-time-minimized').style.display = 'none';
    $('auto-time-status').classList.remove('auto-time-pulse');
    if (window._minimizeInterval) {
        clearInterval(window._minimizeInterval);
        window._minimizeInterval = null;
    }
    var autoTimeStatus = $('auto-time-processing-status');
    if (autoTimeStatus) autoTimeStatus.style.display = 'none';
    if (S.whisperAbortController) {
        S.whisperAbortController.abort();
        S.whisperAbortController = null;
    }
    S.pendingWhisperResult = null;
}

function _isAutoTimeBusy() {
    return ['auto-time-setup-progress', 'auto-time-dl-progress', 'auto-time-running']
        .some(function(id) { var el = $(id); return el && el.style.display !== 'none'; });
}

function _updateMinimizedText() {
    var text = 'Auto-Time Running';
    if ($('auto-time-setup').style.display !== 'none') {
        if ($('auto-time-setup-progress').style.display !== 'none') {
            text = ($('auto-time-setup-dl-text') && $('auto-time-setup-dl-text').textContent) || text;
        }
    } else if ($('auto-time-consent').style.display !== 'none') {
        if ($('auto-time-dl-progress').style.display !== 'none') {
            text = ($('auto-time-dl-text') && $('auto-time-dl-text').textContent) || text;
        }
    } else if ($('auto-time-running').style.display !== 'none') {
        var s = $('auto-time-status');
        if (s && s.textContent) text = s.textContent;
        var d = $('auto-time-status-detail');
        if (d && d.textContent) text += ' \u2014 ' + d.textContent;
    } else if ($('auto-time-result').style.display !== 'none') {
        text = 'Transcription complete';
    }
    var bar = $('auto-time-minimized-text');
    if (bar) bar.textContent = text;
}

export function minimizeAutoTimeModal() {
    const modal = $('auto-time-modal');
    const minimized = $('auto-time-minimized');
    const modalBox = modal?.querySelector('.modal-box');

    // Slide box to bottom-right, fade overlay in place
    modal.style.transition = 'opacity 0.6s ease';
    modal.style.opacity = '0';

    const boxRect = modalBox.getBoundingClientRect();
    const dx = (window.innerWidth - 16) - boxRect.right;
    const dy = (window.innerHeight - 72) - boxRect.bottom;
    modalBox.style.transition = 'transform 0.6s ease';
    modalBox.style.transform = `translate(${dx}px, ${dy}px)`;

    setTimeout(() => {
        modal.style.display = 'none';
        modal.style.transition = '';
        modal.style.opacity = '';

        modalBox.style.transition = '';
        modalBox.style.transform = '';

        minimized.style.display = 'flex';
        minimized.style.opacity = '0.3';
        _updateMinimizedText();

        // Flash 3 times over 2 seconds
        let flashes = 0;
        if (window._minimizeFlashTimer) clearInterval(window._minimizeFlashTimer);
        window._minimizeFlashTimer = setInterval(() => {
            minimized.style.opacity = minimized.style.opacity === '0.3' ? '1' : '0.3';
            flashes++;
            if (flashes >= 6) {
                clearInterval(window._minimizeFlashTimer);
                window._minimizeFlashTimer = null;
                minimized.style.opacity = '1';
            }
        }, 333);

        if (window._minimizeInterval) clearInterval(window._minimizeInterval);
        window._minimizeInterval = setInterval(_updateMinimizedText, 2000);
    }, 300);
}

function restoreAutoTimeModal() {
    if (window._minimizeFlashTimer) {
        clearInterval(window._minimizeFlashTimer);
        window._minimizeFlashTimer = null;
    }
    if (window._minimizeInterval) {
        clearInterval(window._minimizeInterval);
        window._minimizeInterval = null;
    }
    $('auto-time-minimized').style.display = 'none';
    $('auto-time-modal').style.display = 'flex';
}

closeOnOutsideClick($('auto-time-modal'), function() {
    if ($('auto-time-result').style.display !== 'none') return;
    _isAutoTimeBusy() ? minimizeAutoTimeModal() : hideAutoTimeModal();
});
$('auto-time-minimized').onclick = restoreAutoTimeModal;

function _autoTimeSongName() {
    const ps = getPlayerState();
    if (ps && ps.track && ps.track.title) return ps.track.title;
    if (ps && ps.track && ps.track.path) return ps.track.path.split(/[\\/]/).pop();
    return 'the current track';
}

export async function startAutoTime() {
    if (!S.audioBuffer) { showToast('No audio loaded.'); return; }
    if (S.whisperRunning) return;
    S.whisperRunning = true;
    $('auto-time-start').disabled = true;
    $('auto-time-consent').style.display = 'none';
    $('auto-time-running').style.display = 'block';
    $('auto-time-status').textContent = 'Initializing...';
    $('auto-time-status-detail').textContent = '';
    $('auto-time-elapsed').textContent = '';
    startElapsedTimer();
    S.whisperAbortController = new AbortController();
    const useDemucs = $('auto-time-demucs') && $('auto-time-demucs').checked;
    let audioForWhisper = null;
    let whisperRate = null;
    try {
        if (useDemucs) {
            $('auto-time-status').textContent = 'Step 1/2: Separating vocals...';
            $('auto-time-status-detail').textContent = 'Loading Demucs vocal separation model (~173MB)';
            await new Promise(r => setTimeout(r, 50));
            const { separateVocals } = await import('./script.js');
            const vocalResult = await separateVocals(S.audioBuffer, function(msg) {
                $('auto-time-status-detail').textContent = msg;
            });
            audioForWhisper = vocalResult.audio;
            whisperRate = vocalResult.sampleRate;
            $('auto-time-status').textContent = 'Step 2/2: Transcribing vocals...';
            $('auto-time-status-detail').textContent = 'Resampling to 16kHz for Whisper';
            await new Promise(r => setTimeout(r, 50));
        } else {
            $('auto-time-status').textContent = 'Transcribing audio...';
            $('auto-time-status-detail').textContent = '';
        }
        const selectedKey = $('auto-time-model-select').value;
        if (whisperPipeline && whisperActiveModelKey !== selectedKey) {
            whisperPipeline = null;
            whisperModelCached = false;
        }

        // CPU warning for large models (WASM path)
        if (['medium', 'large-v3-turbo'].includes(selectedKey)) {
            var _hasGPU = false;
            try {
                if (navigator.gpu) {
                    var _adapter = await navigator.gpu.requestAdapter();
                    _hasGPU = !!_adapter;
                }
            } catch (_) {}
            if (!_hasGPU) {
                const proceed = await new Promise(resolve => {
                    $('cpu-warning-models').textContent = 'This model is optimized for GPU - it may be very slow on your current hardware. The Tiny or Base model is recommended for CPU.';
                    $('cpu-warning-continue').onclick = () => { $('cpu-warning-modal').style.display = 'none'; resolve(true); };
                    $('cpu-warning-cancel').onclick = () => { $('cpu-warning-modal').style.display = 'none'; resolve(false); };
                    $('cpu-warning-modal').style.display = 'flex';
                });
                if (!proceed) {
                    S.whisperRunning = false;
                    $('auto-time-start').disabled = false;
                    $('auto-time-consent').style.display = 'block';
                    $('auto-time-running').style.display = 'none';
                    return;
                }
            }
        }

        if (!whisperPipeline) {
            $('auto-time-status').textContent = useDemucs ? 'Step 2/2: Loading Whisper model...' : 'Loading model...';
            $('auto-time-status-detail').textContent = 'Downloading speech recognition model...';
            const key = $('auto-time-model-select').value;
            const info = ASR_MODELS[key] || ASR_MODELS['parakeet_0.6B'];
            // WASM/browser only supports Whisper models - use large-v3 as default
            const whisperModelName = 'openai/whisper-large-v3';
            $('auto-time-dl-bar').style.width = '0%';
            $('auto-time-dl-pct').textContent = '0%';
            $('auto-time-dl-text').textContent = 'Downloading ' + info.label + '...';
            $('auto-time-dl-progress').style.display = 'block';
            var dlTotal = 0, dlDoneCount = 0;
            if (!window.__transformers) {
                window.__transformers = import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.0');
            }
            const transformers = await window.__transformers;
            $('auto-time-status').textContent = useDemucs ? 'Step 2/2: Loading Whisper model...' : 'Loading model...';
            $('auto-time-status-detail').textContent = 'Downloading model files (this may take a few minutes)...';
            $('auto-time-status').classList.add('auto-time-pulse');
            whisperPipeline = await transformers.pipeline(
                'automatic-speech-recognition', whisperModelName,
                {
                    device: 'auto', dtype: 'fp32',
                    progress_callback: (progress) => {
                        if (progress.status === 'done') {
                            dlDoneCount++;
                            $('auto-time-dl-text').textContent = 'Downloaded ' + dlDoneCount + '/' + dlTotal + ' files';
                        }
                        if (progress.status === 'initiate') {
                            dlTotal++;
                            $('auto-time-dl-text').textContent = 'Downloading ' + info.label + '... (0/' + dlTotal + ')';
                        }
                        if (progress.status === 'download') {
                            $('auto-time-dl-text').textContent = 'Downloading ' + info.label + '... (' + dlDoneCount + '/' + dlTotal + ')';
                        }
                        if (progress.status === 'progress') {
                            const f = progress.progress;
                            if (f != null) {
                                const pct = Math.min(99, Math.round(f));
                                $('auto-time-dl-bar').style.width = pct + '%';
                                $('auto-time-dl-pct').textContent = pct + '%';
                            }
                        }
                    }
                }
            );
            window.__whisperPipeline = whisperPipeline;
            whisperModelCached = true;
            whisperActiveModelKey = $('auto-time-model-select').value;
            $('auto-time-dl-bar').style.width = '100%';
            $('auto-time-dl-pct').textContent = '100%';
            $('auto-time-dl-text').textContent = 'Model ready!';
            $('auto-time-dl-progress').style.display = 'none';
            $('auto-time-status').classList.remove('auto-time-pulse');
            $('auto-time-status').textContent = useDemucs ? 'Step 2/2: Transcribing vocals...' : 'Transcribing audio...';
            $('auto-time-status-detail').textContent = 'Running speech-recognition model';
            await new Promise(r => setTimeout(r, 50));
        }
        $('auto-time-dl-progress').style.display = 'none';
        $('auto-time-status').textContent = useDemucs ? 'Step 2/2: Transcribing vocals...' : 'Transcribing audio...';
        $('auto-time-status-detail').textContent = 'Running speech-recognition model';
        const WHISPER_SAMPLE_RATE = 16000;
        let audioData;
        if (audioForWhisper && whisperRate) {
            const { resampleAudio } = await import('./script.js');
            audioData = resampleAudio(audioForWhisper, whisperRate, WHISPER_SAMPLE_RATE);
        } else {
            const origRate = S.audioBuffer.sampleRate;
            const origData = S.audioBuffer.getChannelData(0);
            if (origRate === WHISPER_SAMPLE_RATE) {
                audioData = origData;
            } else {
                $('auto-time-status-detail').textContent = 'Resampling audio to 16kHz...';
                const ratio = WHISPER_SAMPLE_RATE / origRate;
                const newLen = Math.round(origData.length * ratio);
                audioData = new Float32Array(newLen);
                for (let i = 0; i < newLen; i++) {
                    const srcIdx = i / ratio;
                    const lo = Math.floor(srcIdx);
                    const hi = Math.min(lo + 1, origData.length - 1);
                    const frac = srcIdx - lo;
                    audioData[i] = origData[lo] * (1 - frac) + origData[hi] * frac;
                }
            }
        }
        const result = await whisperPipeline(audioData, {
            return_timestamps: 'word',
            chunk_length_s: 30,
            stride_length_s: 5,
            signal: S.whisperAbortController.signal,
            language: $('auto-time-lang-select') ? $('auto-time-lang-select').value || undefined : undefined
        });
        const chunks = result.chunks || [];
        if (!chunks.length) {
            showToast('No words were detected. Try a different model size or check your audio.');
            bridge.showDesktopNotification('Auto-Time Complete', 'No words were detected for ' + _autoTimeSongName());
            hideAutoTimeModal(); return;
        }
        S.pendingWhisperResult = chunks;
        $('auto-time-running').style.display = 'none';
        $('auto-time-result').style.display = 'block';
        $('auto-time-result-stats').textContent = chunks.length + ' words detected';
        bridge.showDesktopNotification('Auto-Time Complete', chunks.length + ' words detected for ' + _autoTimeSongName());
        const hasExisting = S.lines.some(l => l.words && l.words.length > 0) || S.lines.some(l => l.text.trim());
        $('auto-time-align').style.display = hasExisting ? '' : 'none';
        if ($('auto-time-minimized').style.display !== 'none') restoreAutoTimeModal();
    } catch (err) {
        if (err.name === 'AbortError') { hideAutoTimeModal(); return; }
        console.error('Auto-Time failed:', err);
        console.error('Full error:', JSON.stringify(err, Object.getOwnPropertyNames(err)));
        $('auto-time-status').classList.remove('auto-time-pulse');
        showToast('Auto-Time failed: ' + (err.message || err) + ' - Check console for details.');
        bridge.showDesktopNotification('Auto-Time Failed', err.message || String(err));
        hideAutoTimeModal();
    } finally {
        S.whisperAbortController = null;
        S.whisperRunning = false;
        $('auto-time-start').disabled = false;
    }
}
window.startAutoTime = startAutoTime;

function saveDebugFiles(label) {
    // Dump original lines + raw transcript before applying (Auto-Time tuning;
    // enabled via config 'debug_auto_time': true). Writes to ~/.cache/Aria/debug/.
    if (!bridge.isReady()) return;
    try {
        const dur = getPlayerState().track?.durationMs || 0;
        const origLrc = exportAs(S.lines.map(l => ({ startMs: l.startMs, endMs: l.endMs, text: l.text, words: l.words })), 'lrc', dur);
        bridge.saveDebugFile('original.lrc', origLrc);
        if (S.pendingWhisperResult) {
            const transcript = S.pendingWhisperResult.map(w => {
                const start = w.timestamp ? w.timestamp[0] : (w.startMs / 1000);
                const end = w.timestamp ? w.timestamp[1] : (w.endMs / 1000);
                return `[${start.toFixed(3)} - ${end.toFixed(3)}] ${w.text}`;
            }).join('\n');
            bridge.saveDebugFile('transcript.txt', transcript);
        }
    } catch (e) {
        console.warn('[Debug] Failed to save debug files:', e);
    }
}

function saveDebugResult() {
    if (!bridge.isReady()) return;
    try {
        const dur = getPlayerState().track?.durationMs || 0;
        const resultLrc = exportAs(S.lines.map(l => ({ startMs: l.startMs, endMs: l.endMs, text: l.text, words: l.words })), 'lrc', dur);
        bridge.saveDebugFile('result.lrc', resultLrc);
    } catch (e) {
        console.warn('[Debug] Failed to save result:', e);
    }
}

export async function applyWhisperReplace() {
    if (!S.pendingWhisperResult) return;
    const chunks = S.pendingWhisperResult;
    if (config.get('debug_auto_time') === true) saveDebugFiles('replace');
    const newLines = [];
    let currentLineWords = [];
    let wordId = 1, lineId = 0;
    function flushLine() {
        if (!currentLineWords.length) return;
        lineId++;
        newLines.push({
            id: lineId,
            startMs: currentLineWords[0].startMs,
            endMs: currentLineWords[currentLineWords.length - 1].endMs,
            text: joinLyricWords(currentLineWords),
            words: currentLineWords.map(w => ({ id: w.id, text: w.text, startMs: w.startMs, endMs: w.endMs }))
        });
        currentLineWords = [];
    }
    chunks.forEach((chunk, i) => {
        const text = chunk.text.trim();
        if (!text) return;
        const startMs = Math.round(chunk.timestamp[0] * 1000);
        const endMs = Math.round(chunk.timestamp[1] * 1000);
        const word = { id: wordId++, text, startMs, endMs };
        const gap = currentLineWords.length > 0 ? startMs - currentLineWords[currentLineWords.length - 1].endMs : 0;
        const isSentenceEnd = /[.!?;:]$/.test(text) && gap > 200;
        const isLongGap = gap > 1000;
        const isLongLine = currentLineWords.length >= 10;
        if ((isSentenceEnd || isLongGap || isLongLine) && currentLineWords.length > 0) flushLine();
        currentLineWords.push(word);
    });
    flushLine();
    if (!newLines.length) { showToast('No words to import.'); return; }
    S.lines = newLines;
    autoFillWords(S.lines);
    const { normalizeLines } = await import('./init.js');
    normalizeLines(S.lines);
    let wid = 1; S.lines.forEach(l => { if (l.words) l.words.forEach(w => w.id = wid++); });
    // ASR word timestamps can overlap slightly - clamp them so save/export
    // don't report overlapping words (same undo step as the apply).
    sanitizeLines(S.lines);
    clampWordOverlaps(S.lines);
    pushHistory();
    const { renderTimeline } = await import('./script.js');
    renderTimeline();
    if (config.get('debug_auto_time') === true) saveDebugResult();
    hideAutoTimeModal(); S.pendingWhisperResult = null;
}

export async function applyWhisperAlign() {
    if (!S.pendingWhisperResult) return;
    const chunks = S.pendingWhisperResult;
    const existingWords = [];
    S.lines.forEach(l => {
        if (l.words && l.words.length > 0) {
            l.words.forEach(w => { existingWords.push({ ...w, origLineId: l.id }); });
        }
    });
    if (!existingWords.length) {
        // No per-word data (e.g. text-only lines without timings): align against
        // the line text instead of silently falling back to Replace.
        let pid = 1;
        S.lines.forEach(l => {
            const text = (l.text || '').trim();
            if (!text) return;
            text.split(/\s+/).forEach(w => {
                existingWords.push({
                    id: pid++, text: w, startMs: null, endMs: null,
                    origLineId: l.id, pseudo: true, matched: false,
                });
            });
        });
        if (!existingWords.length) { applyWhisperReplace(); return; }
    }
    const tWords = chunks.map(c => ({
        text: c.text.trim(), startMs: Math.round(c.timestamp[0] * 1000),
        endMs: Math.round(c.timestamp[1] * 1000),
        clean: c.text.trim().toLowerCase().replace(/[^a-z0-9']/g, '')
    })).filter(w => w.text);
    if (!tWords.length) { showToast('No words in transcript.'); return; }

    // Levenshtein distance
    function levenshtein(a, b) {
        const m = a.length, n = b.length;
        const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
        for (let i = 0; i <= m; i++) dp[i][0] = i;
        for (let j = 0; j <= n; j++) dp[0][j] = j;
        for (let i = 1; i <= m; i++) {
            for (let j = 1; j <= n; j++) {
                dp[i][j] = a[i - 1] === b[j - 1]
                    ? dp[i - 1][j - 1]
                    : 1 + Math.min(dp[i - 1][j - 1], dp[i][j - 1], dp[i - 1][j]);
            }
        }
        return dp[m][n];
    }

    function sim(a, b) {
        const ca = (a.text || '').toLowerCase().replace(/[^a-z0-9']/g, '');
        const cb = (b || '').toLowerCase().replace(/[^a-z0-9']/g, '');
        if (!ca || !cb) return 0;
        if (ca === cb) return 1;
        // Require exact match for very short words
        if (ca.length <= 2 || cb.length <= 2) return ca === cb ? 1 : 0;
        const maxLen = Math.max(ca.length, cb.length);
        return 1 - levenshtein(ca, cb) / maxLen;
    }

    const n = existingWords.length, m = tWords.length;
    const GP = -1, MS = 2, MP = -3;
    const THRESHOLD = 0.7;

    // Build DP table
    const dp = Array.from({ length: n + 1 }, () => Array(m + 1).fill(0));
    for (let i = 1; i <= n; i++) dp[i][0] = dp[i - 1][0] + GP;
    for (let j = 1; j <= m; j++) dp[0][j] = dp[0][j - 1] + GP;
    for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
            const s = sim(existingWords[i - 1], tWords[j - 1].text);
            dp[i][j] = Math.max(
                dp[i - 1][j - 1] + (s >= THRESHOLD ? MS * s : MP),
                dp[i - 1][j] + GP,
                dp[i][j - 1] + GP
            );
        }
    }

    // Backtrack with temporal ordering constraint
    const aligned = new Array(n).fill(null);
    let i = n, j = m;
    while (i > 0 || j > 0) {
        if (i > 0 && j > 0) {
            const s = sim(existingWords[i - 1], tWords[j - 1].text);
            if (dp[i][j] === dp[i - 1][j - 1] + (s >= THRESHOLD ? MS * s : MP)) {
                if (s >= THRESHOLD) aligned[i - 1] = tWords[j - 1];
                i--; j--; continue;
            }
        }
        if (j > 0 && (i === 0 || dp[i][j] === dp[i][j - 1] + GP)) { j--; }
        else { i--; }
    }

    // Post-process: reject out-of-order matches and temporally distant matches
    const MAX_MATCH_DRIFT_MS = 2000;
    // Build line start time map for words without individual timestamps
    const lineStartMap = {};
    S.lines.forEach(l => { lineStartMap[l.id] = l.startMs; });
    let lastMatchedJ = -1;
    for (let idx = 0; idx < n; idx++) {
        if (aligned[idx]) {
            const tw = aligned[idx];
            const jIdx = tWords.indexOf(tw);
            if (jIdx <= lastMatchedJ) {
                aligned[idx] = null; // Reject out-of-order match
            } else {
                // Use word timestamp if available, otherwise fall back to line start time
                const refTime = existingWords[idx].startMs != null
                    ? existingWords[idx].startMs
                    : (lineStartMap[existingWords[idx].origLineId] || 0);
                if (Math.abs(tw.startMs - refTime) > MAX_MATCH_DRIFT_MS) {
                    aligned[idx] = null; // Reject temporally distant match
                } else {
                    lastMatchedJ = jIdx;
                }
            }
        }
    }

    // Reject matches that would rearrange word order within a line
    let prevLineId = null, prevMatchedStart = -1, wordIdxInLine = 0;
    for (let idx = 0; idx < n; idx++) {
        const ew = existingWords[idx];
        if (ew.origLineId !== prevLineId) {
            prevLineId = ew.origLineId;
            prevMatchedStart = lineStartMap[ew.origLineId] || 0;
            wordIdxInLine = 0;
        }
        if (aligned[idx]) {
            if (aligned[idx].startMs < prevMatchedStart) {
                aligned[idx] = null; // Would reorder words - reject
            } else {
                prevMatchedStart = aligned[idx].startMs;
            }
        } else {
            // Unmatched - advance reference so later matches can't jump before this word
            prevMatchedStart += 200; // assume ~200ms per word
        }
        wordIdxInLine++;
    }

    // Apply timestamps to matched words
    existingWords.forEach((ew, idx) => {
        const tw = aligned[idx];
        if (tw) { ew.startMs = tw.startMs; ew.endMs = tw.endMs; ew.matched = true; }
    });

    // Interpolate timestamps for unmatched words (only within same line)
    for (let idx = 0; idx < n; idx++) {
        if (!aligned[idx]) {
            const ew = existingWords[idx];
            const lineId = ew.origLineId;
            // Skip interpolation for words in lines with no matches at all
            const lineHasMatch = existingWords.some(w => w.origLineId === lineId && w.matched);
            if (!lineHasMatch) { idx++; while (idx < n && !aligned[idx] && existingWords[idx].origLineId === lineId) idx++; continue; }
            // Find nearest matched neighbors WITHIN SAME LINE only
            let prevEnd = null, nextStart = null;
            for (let k = idx - 1; k >= 0; k--) {
                if (existingWords[k].origLineId !== lineId) break;
                if (aligned[k]) { prevEnd = existingWords[k].endMs; break; }
            }
            for (let k = idx + 1; k < n; k++) {
                if (existingWords[k].origLineId !== lineId) break;
                if (aligned[k]) { nextStart = existingWords[k].startMs; break; }
            }
            if (prevEnd !== null && nextStart !== null) {
                // Interpolate between neighbors
                const unmatched = [];
                for (let k = idx; k < n && !aligned[k]; k++) unmatched.push(k);
                const slot = (nextStart - prevEnd) / (unmatched.length + 1);
                unmatched.forEach((k, si) => {
                    existingWords[k].startMs = Math.round(prevEnd + slot * (si + 1));
                    existingWords[k].endMs = Math.round(prevEnd + slot * (si + 2));
                });
                idx += unmatched.length - 1;
            } else if (prevEnd !== null) {
                existingWords[idx].startMs = prevEnd;
                existingWords[idx].endMs = prevEnd + 200;
            }
        }
    }

    // Clamp line boundaries to ±1s of original timing
    const MAX_DRIFT_MS = 1000;
    const updatedLines = [];
    S.lines.forEach(l => {
        const ws = existingWords.filter(w => w.origLineId === l.id);
        const lineHasMatch = ws.some(w => w.matched);
        if (ws.length > 0 && lineHasMatch) {
            const allPseudo = ws.every(w => w.pseudo);
            const firstStart = ws.find(w => typeof w.startMs === 'number');
            const lastEnd = ws.slice().reverse().find(w => typeof w.endMs === 'number');
            if (allPseudo && firstStart) {
                // Text-only line: no trustworthy original timing, so derive the
                // line span directly from the aligned words (no ±1s clamp).
                updatedLines.push({
                    ...l, words: ws.map(w => ({ id: w.id, text: w.text, startMs: w.startMs, endMs: w.endMs })),
                    startMs: Math.round(firstStart.startMs),
                    endMs: Math.round(lastEnd ? lastEnd.endMs : firstStart.startMs + 1000),
                    text: joinLyricWords(ws)
                });
                return;
            }
            const rawStart = ws[0].startMs;
            const rawEnd = ws[ws.length - 1].endMs;
            const clampedStart = Math.max(l.startMs - MAX_DRIFT_MS, Math.min(l.startMs + MAX_DRIFT_MS, rawStart));
            const clampedEnd = Math.max(l.endMs - MAX_DRIFT_MS, Math.min(l.endMs + MAX_DRIFT_MS, rawEnd));
            updatedLines.push({
                ...l, words: ws.map(w => ({ id: w.id, text: w.text, startMs: w.startMs, endMs: w.endMs })),
                startMs: clampedStart, endMs: clampedEnd,
                text: joinLyricWords(ws)
            });
        } else { updatedLines.push({ ...l }); }
    });
    S.lines = updatedLines;
    autoFillWords(S.lines);
    const { normalizeLines } = await import('./init.js');
    normalizeLines(S.lines);
    let wid = 1; S.lines.forEach(l => { if (l.words) l.words.forEach(w => w.id = wid++); });
    // ASR word timestamps can overlap slightly - clamp them so save/export
    // don't report overlapping words (same undo step as the align).
    sanitizeLines(S.lines);
    clampWordOverlaps(S.lines);
    pushHistory();
    const { renderTimeline } = await import('./script.js');
    renderTimeline();
    if (config.get('debug_auto_time') === true) saveDebugResult();
    hideAutoTimeModal();
    S.pendingWhisperResult = null;
}

