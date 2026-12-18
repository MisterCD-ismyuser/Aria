// ── Central Config Store ──
// All settings live here in memory, backed by ~/.config/Aria/config.json via the Python bridge.
// Never use localStorage or sessionStorage.

import * as bridge from './bridge.js';

let _config = {};
let _loaded = false;

// Load config from bridge (config.json) into memory.
// Call this once on bridge-ready.
export function load() {
    if (_loaded) return _config;
    // Check if inline script already loaded config
    if (window._initialConfig) {
        _config = window._initialConfig;
        delete window._initialConfig;
        _loaded = true;
        return _config;
    }
    if (!bridge.isReady()) return _config;
    try {
        const json = bridge.loadConfig();
        // loadConfig may return a promise (PyQt6) or a string
        if (json && typeof json.then === 'function') {
            json.then(function(raw) {
                try { _config = JSON.parse(raw || '{}'); } catch(_e) { _config = {}; }
                _loaded = true;
            });
            return _config;
        }
        _config = JSON.parse(json || '{}');
        _loaded = true;
    } catch(e) {
        console.warn('[Config] Failed to load:', e);
        _config = {};
        _loaded = true;
    }
    return _config;
}

// Get a config value by key. Returns defaultVal if not set.
export function get(key, defaultVal) {
    const val = _config[key];
    return val !== undefined ? val : defaultVal;
}

// Set a config value and persist to config.json.
export function set(key, value) {
    _config[key] = value;
    _schedulePersist();
}

// Set multiple values at once and persist.
export function setAll(obj) {
    Object.assign(_config, obj);
    _schedulePersist();
}

// Get the entire config object (copy).
export function getAll() {
    return { ..._config };
}

// Whether config has been loaded from bridge.
export function isLoaded() {
    return _loaded;
}

// Persist current config to config.json via bridge.
export function save() {
    _persist();
}

// Coalesce rapid config.set calls (e.g. slider drags) into one bridge
// saveConfig instead of one per event. The Python side already debounces
// the disk write by 300ms, so this just matches that on the JS side.
let _persistTimer = null;
function _schedulePersist() {
    if (_persistTimer) clearTimeout(_persistTimer);
    _persistTimer = setTimeout(() => {
        _persistTimer = null;
        _persist();
    }, 300);
}

function _persist() {
    if (!bridge.isReady() || !_loaded) return;
    // The lyrics-editor undo history and working session are persisted
    // separately (bridge saveEditorHistory / saveEditorSession) and must
    // never ride along on general config saves - they can be multi-MB and
    // were stuttering the UI on every flush.
    const { history: _history, session: _session, ...rest } = _config;
    bridge.saveConfig(rest);
}

// Auto-load from window._initialConfig if the inline script in index.html
// has already populated it. This avoids the race where modules like
// theme.js or keybindings.js call config.get() before the
// bridge-ready handler runs config.load().
//
// If _initialConfig isn't set yet, leave _config empty and let the
// bridge-ready handler in app.js call config.load() to fill it in.
if (typeof window !== "undefined" && window._initialConfig) {
    _config = window._initialConfig;
    delete window._initialConfig;
    _loaded = true;
}
