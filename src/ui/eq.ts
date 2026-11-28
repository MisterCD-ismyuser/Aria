// ── Equalizer UI ──
//
// 10-band graphic EQ with presets. Opens a modal when the EQ button
// in the global player bar is clicked.

import * as bridge from '../../bridge.js';
import { closeOnOutsideClick } from './modal-helpers.js';

const BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const BAND_LABELS = ['31', '62', '125', '250', '500', '1K', '2K', '4K', '8K', '16K'];
const MIN_GAIN = -12;
const MAX_GAIN = 12;

const BUILTIN_PRESETS: Record<string, number[]> = {
    flat:       [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    rock:       [5, 4, 3, 1, -1, -1, 1, 3, 4, 5],
    pop:        [-1, -1, 0, 2, 4, 4, 2, 0, -1, -2],
    jazz:       [3, 2, 1, 2, -2, -2, 0, 1, 3, 4],
    classical:  [4, 3, 2, 1, -1, -1, 0, 2, 3, 4],
    bass_boost: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
    treble_boost: [0, 0, 0, 0, 0, 0, 2, 4, 5, 6],
    vocal:      [-2, -1, 0, 3, 5, 5, 3, 1, 0, -1],
};

let _currentGains: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
let _customPresets: Record<string, number[]> = {};
let _initialized = false;
let _eqEnabled = false;

function getAllPresets(): Record<string, number[]> {
    return { ...BUILTIN_PRESETS, ..._customPresets };
}

function ensureModal(): void {
    if (_initialized) return;
    _initialized = true;
    loadCustomPresets();
    buildBands();
    loadGains();
    loadEnabled();
}

function loadCustomPresets(): void {
    try {
        const raw = bridge.getCustomEqPresets();
        const result = raw && typeof raw.then === 'function' ? raw : raw;
        Promise.resolve(result).then(r => {
            try {
                _customPresets = JSON.parse(r || '{}');
                populatePresetDropdown();
            } catch (_) {}
        });
    } catch (_) {}
}

function populatePresetDropdown(): void {
    const select = document.getElementById('eq-preset') as HTMLSelectElement | null;
    if (!select) return;
    const current = select.value;
    select.innerHTML = '';
    // Built-in presets
    for (const name of Object.keys(BUILTIN_PRESETS)) {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name.charAt(0).toUpperCase() + name.slice(1).replace(/_/g, ' ');
        select.appendChild(opt);
    }
    // Custom presets
    if (Object.keys(_customPresets).length > 0) {
        const sep = document.createElement('option');
        sep.disabled = true;
        sep.textContent = '── Custom ──';
        select.appendChild(sep);
        for (const name of Object.keys(_customPresets)) {
            const opt = document.createElement('option');
            opt.value = `custom:${name}`;
            opt.textContent = name;
            select.appendChild(opt);
        }
    }
    // Restore selection
    if (current) select.value = current;
}

function buildBands(): void {
    const container = document.getElementById('eq-bands');
    const labels = document.getElementById('eq-labels');
    if (!container || !labels) return;

    container.innerHTML = '';
    labels.innerHTML = '';

    for (let i = 0; i < BANDS.length; i++) {
        const col = document.createElement('div');
        col.style.cssText = 'display:flex; flex-direction:column; align-items:center; gap:4px; flex:1; max-width:40px;';

        const val = document.createElement('span');
        val.id = `eq-val-${i}`;
        val.style.cssText = 'font-size:calc(11px + var(--font-offset)); color:var(--text-muted); min-width:30px; text-align:center;';
        val.textContent = '0';

        const slider = document.createElement('input');
        slider.type = 'range';
        slider.min = String(MIN_GAIN);
        slider.max = String(MAX_GAIN);
        slider.step = '0.5';
        slider.value = '0';
        slider.id = `eq-band-${i}`;
        slider.style.cssText = 'writing-mode:vertical-lr; direction:rtl; width:24px; height:140px; accent-color:var(--accent); cursor:pointer;';

        slider.addEventListener('input', () => {
            const gain = parseFloat(slider.value);
            _currentGains[i] = gain;
            val.textContent = gain > 0 ? `+${gain}` : String(gain);
            applyGains();
        });

        col.appendChild(val);
        col.appendChild(slider);
        container.appendChild(col);

        const label = document.createElement('div');
        label.style.cssText = 'flex:1; max-width:40px; text-align:center; font-size:calc(10px + var(--font-offset)); color:var(--text-muted);';
        label.textContent = BAND_LABELS[i];
        labels.appendChild(label);
    }

    // Preset selector
    const presetSelect = document.getElementById('eq-preset') as HTMLSelectElement | null;
    if (presetSelect) {
        presetSelect.addEventListener('change', () => {
            const val = presetSelect.value;
            if (val.startsWith('custom:')) {
                const name = val.slice(7);
                const preset = _customPresets[name];
                if (preset) setGains(preset, false);
            } else {
                const preset = BUILTIN_PRESETS[val];
                if (preset) setGains(preset, false);
            }
        });
    }

    // Reset button
    const resetBtn = document.getElementById('eq-reset');
    if (resetBtn) {
        resetBtn.addEventListener('click', () => {
            setGains(BUILTIN_PRESETS.flat, false);
            const presetSelect = document.getElementById('eq-preset') as HTMLSelectElement | null;
            if (presetSelect) presetSelect.value = 'flat';
        });
    }

    // Enabled toggle
    const enabledCb = document.getElementById('eq-enabled') as HTMLInputElement | null;
    if (enabledCb) {
        enabledCb.addEventListener('change', () => {
            _eqEnabled = enabledCb.checked;
            bridge.setEqEnabled(_eqEnabled);
            updateSlidersEnabled();
            updateEqButtonState();
        });
    }

    // Save preset button
    const saveBtn = document.getElementById('eq-save-preset');
    if (saveBtn) {
        saveBtn.addEventListener('click', () => {
            const nameInput = document.getElementById('eq-preset-name') as HTMLInputElement | null;
            if (!nameInput) return;
            const name = nameInput.value.trim();
            if (!name) { nameInput.focus(); return; }
            const key = name.toLowerCase().replace(/\s+/g, '_');
            _customPresets[key] = [..._currentGains];
            bridge.saveCustomEqPresets(_customPresets);
            populatePresetDropdown();
            const select = document.getElementById('eq-preset') as HTMLSelectElement | null;
            if (select) select.value = `custom:${key}`;
            nameInput.value = '';
        });
    }

    // Delete preset button
    const deleteBtn = document.getElementById('eq-delete-preset');
    if (deleteBtn) {
        deleteBtn.addEventListener('click', () => {
            const select = document.getElementById('eq-preset') as HTMLSelectElement | null;
            if (!select || !select.value.startsWith('custom:')) return;
            const name = select.value.slice(7);
            delete _customPresets[name];
            bridge.saveCustomEqPresets(_customPresets);
            populatePresetDropdown();
            select.value = 'flat';
            setGains(BUILTIN_PRESETS.flat, false);
        });
    }
}

function setGains(gains: number[], updateDropdown: boolean = true): void {
    for (let i = 0; i < BANDS.length; i++) {
        _currentGains[i] = gains[i] || 0;
        const slider = document.getElementById(`eq-band-${i}`) as HTMLInputElement | null;
        const val = document.getElementById(`eq-val-${i}`);
        if (slider) slider.value = String(_currentGains[i]);
        if (val) val.textContent = _currentGains[i] > 0 ? `+${_currentGains[i]}` : String(_currentGains[i]);
    }
    applyGains();
}

// Throttle the bridge EQ update so dragging a band slider doesn't send a
// QWebChannel call (plus EQ filter update) on every input event.
let _eqTimer: ReturnType<typeof setTimeout> | null = null;
function applyGains(): void {
    if (_eqTimer) clearTimeout(_eqTimer);
    _eqTimer = setTimeout(() => {
        _eqTimer = null;
        bridge.setEq(_currentGains);
    }, 80);
}

function loadGains(): void {
    try {
        const raw = bridge.getEqGains();
        const result = raw && typeof raw.then === 'function' ? raw : raw;
        Promise.resolve(result).then(r => {
            try {
                const gains = JSON.parse(r || '[0,0,0,0,0,0,0,0,0,0]');
                if (Array.isArray(gains) && gains.length === 10) {
                    _currentGains = gains;
                    setGains(gains, false);
                    // Detect preset
                    const presetSelect = document.getElementById('eq-preset') as HTMLSelectElement | null;
                    if (presetSelect) {
                        const allPresets = getAllPresets();
                        for (const [name, preset] of Object.entries(allPresets)) {
                            if (preset.every((v, i) => v === gains[i])) {
                                presetSelect.value = BUILTIN_PRESETS[name] ? name : `custom:${name}`;
                                return;
                            }
                        }
                        presetSelect.value = 'flat';
                    }
                }
            } catch (_) {}
        });
    } catch (_) {}
}

function loadEnabled(): void {
    try {
        const raw = bridge.getEqEnabled();
        const result = raw && typeof raw.then === 'function' ? raw : raw;
        Promise.resolve(result).then(r => {
            try {
                _eqEnabled = JSON.parse(r || 'false');
                const cb = document.getElementById('eq-enabled') as HTMLInputElement | null;
                if (cb) cb.checked = _eqEnabled;
                updateSlidersEnabled();
                updateEqButtonState();
            } catch (_) {}
        });
    } catch (_) {}
}

function updateSlidersEnabled(): void {
    for (let i = 0; i < BANDS.length; i++) {
        const slider = document.getElementById(`eq-band-${i}`) as HTMLInputElement | null;
        if (slider) slider.disabled = !_eqEnabled;
    }
    const presetSelect = document.getElementById('eq-preset') as HTMLSelectElement | null;
    const saveBtn = document.getElementById('eq-save-preset');
    const deleteBtn = document.getElementById('eq-delete-preset');
    const resetBtn = document.getElementById('eq-reset');
    if (presetSelect) presetSelect.disabled = !_eqEnabled;
    if (saveBtn) saveBtn.disabled = !_eqEnabled;
    if (deleteBtn) deleteBtn.disabled = !_eqEnabled;
    if (resetBtn) resetBtn.disabled = !_eqEnabled;
}

export function showEqModal(): void {
    ensureModal();
    const modal = document.getElementById('eq-modal');
    if (modal) {
        modal.style.display = 'flex';
        closeOnOutsideClick(modal, () => { modal.style.display = 'none'; });
    }
}

export function updateEqButtonState(): void {
    for (const id of ['gpb-eq', 'cdp-bar-eq']) {
        const eqBtn = document.getElementById(id);
        if (eqBtn) eqBtn.classList.toggle('active', _eqEnabled);
    }
}

export function initEqButton(host: HTMLElement): void {
    loadEnabled(); // restore EQ state without needing to open the modal
    const eqBtn = host.querySelector('#gpb-eq, #cdp-bar-eq');
    if (eqBtn) {
        eqBtn.addEventListener('click', () => showEqModal());
        updateEqButtonState();
    }
}
