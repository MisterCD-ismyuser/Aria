import { $ } from './db.js';
import * as bridge from './bridge.js';
import * as config from './config.js';

// ── Theme System ──
export const THEME_KEY = 'aria_theme';
export const CUSTOM_THEME_KEY = 'aria_custom_theme';
export const THEMES = {
    aria: {
        label: 'Aria',
        icon: 'fa-music',
        vars: {
            '--bg-dark': '#050e15', '--bg-panel': '#091926',
            '--accent': '#66b3ff', '--accent-hover': '#85c4ff',
            '--text-main': '#f1fff2', '--text-muted': '#3e65a3',
            '--border': '#0b1d2c', '--word-bg': 'rgba(15,30,50,0.7)', '--word-border': 'rgba(25,50,75,0.8)',
            '--word-highlight': '#66b3ff',
            '--bg-highlight': '#764cff',
            '--text-shadow': '0 1px 2px rgba(0,0,0,0.5)'
        }
    },
    dark: {
        label: 'Dark',
        icon: 'fa-moon',
        vars: {
            '--bg-dark': '#0f0f11', '--bg-panel': '#1a1a1d',
            '--accent': '#66b3ff', '--accent-hover': '#85c4ff',
            '--text-main': '#ffffff', '--text-muted': '#8e8e93',
            '--border': '#333336', '--word-bg': 'rgba(42,42,46,0.7)', '--word-border': 'rgba(68,68,74,0.8)',
            '--word-highlight': '#66b3ff',
            '--bg-highlight': '#8a60ff',
            '--text-shadow': '0 1px 2px rgba(0,0,0,0.5)'
        }
    },
    homage: {
        label: 'Homage',
        icon: 'fa-palette',
        vars: {
            '--bg-dark': '#0f0f11', '--bg-panel': '#1a1a1d',
            '--accent': '#ff6b00', '--accent-hover': '#ff8533',
            '--text-main': '#ffffff', '--text-muted': '#8e8e93',
            '--border': '#333336', '--word-bg': 'rgba(42,42,46,0.7)', '--word-border': 'rgba(68,68,74,0.8)',
            '--word-highlight': '#ff6b00',
            '--bg-highlight': '#7c25ff',
            '--text-shadow': '0 1px 2px rgba(0,0,0,0.5)'
        }
    },
    midnightaria: {
        label: 'Midnight Aria',
        icon: 'fa-water',
        vars: {
            '--bg-dark': '#03070b', '--bg-panel': '#050e15',
            '--accent': '#4e8cc2', '--accent-hover': '#6ba6d4',
            '--text-main': '#f1fff2', '--text-muted': '#2e4c79',
            '--border': '#091621', '--word-bg': 'rgba(8,18,30,0.7)', '--word-border': 'rgba(15,30,50,0.8)',
            '--word-highlight': '#4e8cc2',
            '--bg-highlight': '#7755bf',
            '--text-shadow': '0 1px 2px rgba(0,0,0,0.5)'
        }
    },
    purrple: {
        label: 'Purrple',
        icon: 'fa-heart',
        vars: {
            '--bg-dark': '#14001a', '--bg-panel': '#1d1425',
            '--accent': '#953eec', '--accent-hover': '#a862f0',
            '--text-main': '#fce4ec', '--text-muted': '#ac7bc4',
            '--border': '#44204a', '--word-bg': 'rgba(40,20,50,0.7)', '--word-border': 'rgba(60,30,75,0.8)',
            '--word-highlight': '#953eec',
            '--bg-highlight': '#66b3ff',
            '--text-shadow': '0 1px 2px rgba(0,0,0,0.5)'
        }
    },
    light: {
        label: 'Light',
        icon: 'fa-sun',
        vars: {
            '--bg-dark': '#f0f0f2', '--bg-panel': '#ffffff',
            '--accent': '#007aff', '--accent-hover': '#0062cc',
            '--text-main': '#1d1d1f', '--text-muted': '#6e6e73',
            '--border': '#d2d2d7', '--word-bg': 'rgba(210,210,215,0.5)', '--word-border': 'rgba(180,180,185,0.6)',
            '--word-highlight': '#007aff',
            '--bg-highlight': '#8a60ff',
            '--text-shadow': 'none'
        }
    },
    ocean: {
        label: 'Ocean',
        icon: 'fa-moon',
        vars: {
            '--bg-dark': '#0a1628', '--bg-panel': '#0f2035',
            '--accent': '#4fc3f7', '--accent-hover': '#81d4fa',
            '--text-main': '#e1f5fe', '--text-muted': '#7eacc8',
            '--border': '#1a3a5c', '--word-bg': 'rgba(20,50,80,0.7)', '--word-border': 'rgba(30,70,110,0.8)',
            '--word-highlight': '#4fc3f7',
            '--bg-highlight': '#9a78ff',
            '--text-shadow': '0 1px 2px rgba(0,0,0,0.5)'
        }
    },
    forest: {
        label: 'Forest',
        icon: 'fa-leaf',
        vars: {
            '--bg-dark': '#0f1a12', '--bg-panel': '#152218',
            '--accent': '#66bb6a', '--accent-hover': '#81c784',
            '--text-main': '#e8f5e9', '--text-muted': '#7aab7e',
            '--border': '#2a4a2e', '--word-bg': 'rgba(30,60,35,0.7)', '--word-border': 'rgba(40,80,45,0.8)',
            '--word-highlight': '#66bb6a',
            '--bg-highlight': '#01ffd9',
            '--text-shadow': '0 1px 2px rgba(0,0,0,0.5)'
        }
    },
    sunset: {
        label: 'Sunset',
        icon: 'fa-sun',
        vars: {
            '--bg-dark': '#1a0f0a', '--bg-panel': '#251510',
            '--accent': '#ff7043', '--accent-hover': '#ff8a65',
            '--text-main': '#fbe9e7', '--text-muted': '#c49080',
            '--border': '#4a2a1a', '--word-bg': 'rgba(60,30,20,0.7)', '--word-border': 'rgba(80,40,25,0.8)',
            '--word-highlight': '#ff7043',
            '--bg-highlight': '#ffd902',
            '--text-shadow': '0 1px 2px rgba(0,0,0,0.5)'
        }
    },
    rose: {
        label: 'Rose',
        icon: 'fa-heart',
        vars: {
            '--bg-dark': '#1a0f14', '--bg-panel': '#251520',
            '--accent': '#ec407a', '--accent-hover': '#f06292',
            '--text-main': '#fce4ec', '--text-muted': '#c47a8e',
            '--border': '#4a2035', '--word-bg': 'rgba(60,25,40,0.7)', '--word-border': 'rgba(80,30,55,0.8)',
            '--word-highlight': '#ec407a',
            '--bg-highlight': '#ad34c2',
            '--text-shadow': '0 1px 2px rgba(0,0,0,0.5)'
        }
    }
};
export const CUSTOM_VAR_KEYS = ['--bg-dark', '--bg-panel', '--accent', '--text-main', '--text-muted', '--border', '--word-highlight', '--bg-highlight', '--text-shadow'];

export function applyTheme(name) {
    if (name === 'light' && document.documentElement.style.getPropertyValue('--bg-dark') !== '#f0f0f2') {
        var toast = document.createElement('div');
        toast.textContent = 'Flash Bang!';
        toast.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:var(--bg-panel);color:var(--accent);border:1px solid var(--border);border-radius:8px;padding:24px 56px;font-size: calc(32px + var(--font-offset));font-weight:700;z-index:99999;box-shadow:0 4px 20px rgba(0,0,0,0.4);pointer-events:none;';
        document.body.appendChild(toast);
        setTimeout(() => toast.remove(), 500);
        setTimeout(() => applyThemeImmediate(name), 500);
        config.set(THEME_KEY, name);
        document.querySelectorAll('.theme-swatch').forEach(el => el.classList.toggle('active', el.dataset.theme === name));
        return;
    }
    applyThemeImmediate(name);
}

export function applyThemeImmediate(name) {
    const root = document.documentElement;
    if (name === 'custom') {
        try {
            const custom = config.get(CUSTOM_THEME_KEY, {});
            CUSTOM_VAR_KEYS.forEach(k => { if (custom[k]) root.style.setProperty(k, custom[k]); });
            // Custom palettes may carry a persisted --accent-hover. Older
            // palettes don't, so derive a matching lighter hover from the
            // custom accent instead.
            if (custom['--accent-hover']) {
                root.style.setProperty('--accent-hover', custom['--accent-hover']);
            } else {
                const accent = custom['--accent'] || root.style.getPropertyValue('--accent') || '#66b3ff';
                root.style.setProperty('--accent-hover', lightenHex(accent, 0.2));
            }
            // Editor word-box colors aren't custom vars either - derive themed
            // tints from the custom palette (or use persisted ones).
            if (custom['--word-bg'] && custom['--word-border']) {
                root.style.setProperty('--word-bg', custom['--word-bg']);
                root.style.setProperty('--word-border', custom['--word-border']);
            } else {
                const bgPanel = custom['--bg-panel'] || root.style.getPropertyValue('--bg-panel');
                const border = custom['--border'] || root.style.getPropertyValue('--border');
                if (bgPanel && border) {
                    root.style.setProperty('--word-bg', `color-mix(in srgb, ${bgPanel} 55%, ${border})`);
                    root.style.setProperty('--word-border', `color-mix(in srgb, ${border} 75%, ${bgPanel})`);
                }
            }
        } catch(e) {}
    } else if (THEMES[name]) {
        Object.entries(THEMES[name].vars).forEach(([k, v]) => root.style.setProperty(k, v));
    }
    // Safety net: ensure --accent-hover is always defined for any theme.
    const accentHover = getComputedStyle(root).getPropertyValue('--accent-hover').trim();
    if (!accentHover) {
        const accent = root.style.getPropertyValue('--accent') || '#66b3ff';
        root.style.setProperty('--accent-hover', lightenHex(accent, 0.2));
    }
    // Signal that a theme has actually been applied - the boot splash stays
    // hidden until this fires (so it never shows the Aria default colors),
    // and the neutral pre-theme backdrop switches to the theme background.
    // Custom themes are only truly applied once config is loaded (the boot
    // apply for 'custom' can't know the palette yet), so wait for those.
    if (typeof window !== 'undefined' && (name !== 'custom' || config.isLoaded())) {
        window._ariaThemeApplied = true;
        document.body.classList.add('theme-ready');
        const ls = document.getElementById('loading-screen');
        if (ls) ls.classList.add('themed');
    }
    config.set(THEME_KEY, name);
    document.querySelectorAll('.theme-swatch').forEach(el => {
        el.classList.toggle('active', el.dataset.theme === name);
    });
    syncCustomColorInputs();
    if (typeof window.saveConfig === 'function') window.saveConfig();
    // Redraw waveforms with new theme color (editor page only)
    if (document.getElementById('timeline-container')) {
        import('./state.js').then(({ S }) => {
            S.waveformCache.clear();
            import('./script.js').then(m => { if (typeof m.renderTimeline === 'function') m.renderTimeline(); });
        });
    }
    // Update taskbar/dock icon with theme colors
    const bgPanel = getComputedStyle(root).getPropertyValue('--bg-panel').trim() || '#091926';
    const accent = getComputedStyle(root).getPropertyValue('--accent').trim() || '#66b3ff';
    import('./bridge.js').then(b => b.setTaskbarIcon(bgPanel, accent)).catch(() => {});
}

export function syncCustomColorInputs() {
    const labels = { '--bg-dark': 'Background', '--bg-panel': 'Panel', '--accent': 'Accent', '--text-main': 'Text', '--text-muted': 'Muted', '--border': 'Border' };
    CUSTOM_VAR_KEYS.forEach(k => {
        const input = $('custom-' + k.replace('--', ''));
        if (!input) return;
        if (k === '--text-shadow') {
            const computed = getComputedStyle(document.documentElement).getPropertyValue(k).trim();
            input.checked = computed !== 'none' && computed !== '';
            return;
        }
        const computed = getComputedStyle(document.documentElement).getPropertyValue(k).trim();
        input.value = rgbToHex(computed) || input.value;
    });
}

export function rgbToHex(rgb) {
    if (!rgb || rgb.startsWith('#')) return rgb || '';
    const m = rgb.match(/(\d+)/g);
    if (!m || m.length < 3) return '';
    return '#' + m.slice(0, 3).map(x => (+x).toString(16).padStart(2, '0')).join('');
}

/** Add derived editor word-box colors to a custom palette (not custom vars,
 *  so they're derived from the palette's panel/border for self-containment). */
function addDerivedWordColors(custom) {
    const bgPanel = custom['--bg-panel'];
    const border = custom['--border'];
    if (bgPanel && border) {
        if (!custom['--word-bg']) custom['--word-bg'] = `color-mix(in srgb, ${bgPanel} 55%, ${border})`;
        if (!custom['--word-border']) custom['--word-border'] = `color-mix(in srgb, ${border} 75%, ${bgPanel})`;
    }
}

/** Lighten a hex color toward white by `amount` (0..1). Used to derive a
 *  matching --accent-hover from a custom theme's --accent. */
export function lightenHex(hex, amount) {
    if (!hex) return hex;
    let h = String(hex).trim();
    if (h.startsWith('#')) h = h.slice(1);
    if (!/^[0-9a-fA-F]{6}$/.test(h)) return hex;
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    const lr = Math.round(r + (255 - r) * amount);
    const lg = Math.round(g + (255 - g) * amount);
    const lb = Math.round(b + (255 - b) * amount);
    return '#' + [lr, lg, lb].map(x => x.toString(16).padStart(2, '0')).join('');
}

export function setCustomThemeVar(varName, value) {
    document.documentElement.style.setProperty(varName, value);
    // Snapshot ALL 8 computed CSS var values into aria_custom_theme.
    // This makes it a complete self-contained palette, not just the
    // single var the user changed - so it survives a restart intact.
    const custom = {};
    const root = document.documentElement;
    CUSTOM_VAR_KEYS.forEach(k => {
        const v = root.style.getPropertyValue(k) || getComputedStyle(root).getPropertyValue(k);
        if (v) custom[k] = v.trim();
    });
    // Persist a derived accent-hover so saved custom palettes stay
    // self-contained (it isn't a CUSTOM_VAR_KEYS entry).
    const acc = custom['--accent'];
    if (acc && !custom['--accent-hover']) custom['--accent-hover'] = lightenHex(acc, 0.2);
    addDerivedWordColors(custom);
    config.set(CUSTOM_THEME_KEY, custom);
    config.set(THEME_KEY, 'custom');
    document.querySelectorAll('.theme-swatch').forEach(el => el.classList.toggle('active', el.dataset.theme === 'custom'));
    const customPanel = $('custom-theme-panel');
    if (customPanel) customPanel.style.display = 'block';
    if (typeof window.saveConfig === 'function') window.saveConfig();
    import('./state.js').then(({ S }) => { S.waveformCache.clear(); import('./script.js').then(m => m.renderTimeline?.()); });
    const bgPanel = getComputedStyle(document.documentElement).getPropertyValue('--bg-panel').trim() || '#091926';
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#66b3ff';
    import('./bridge.js').then(b => b.setTaskbarIcon(bgPanel, accent)).catch(() => {});
}

// ── Theme Presets ──
export const PRESETS_KEY = 'aria_theme_presets';

export function getPresets() {
    if (window._ariaPresets) return window._ariaPresets;
    if (bridge.isReady()) {
        try {
            var result = bridge.loadThemes();
            if (result && typeof result.then === 'function') {
                result.then(function(json) {
                    window._ariaPresets = JSON.parse(json || '[]');
                    renderPresets();
                });
                return [];
            }
            return JSON.parse(result || '[]');
        } catch(e) { return []; }
    }
    return [];
}

export function persistPresets(presets) {
    if (bridge.isReady()) {
        bridge.saveThemes(JSON.stringify(presets));
    }
}

export function savePreset(name) {
    // Read from computed CSS styles on :root, not from INPUT elements.
    // This works regardless of whether the settings modal has been
    // opened and the color inputs have been initialized.
    const custom = {};
    const root = document.documentElement;
    CUSTOM_VAR_KEYS.forEach(k => {
        const v = root.style.getPropertyValue(k) || getComputedStyle(root).getPropertyValue(k);
        if (v) custom[k] = v.trim();
    });
    // Persist a derived accent-hover so saved presets keep the correct
    // hover color (play button, etc.) when reapplied.
    const acc = custom['--accent'];
    if (acc && !custom['--accent-hover']) custom['--accent-hover'] = lightenHex(acc, 0.2);
    addDerivedWordColors(custom);
    const presets = getPresets();
    presets.push({ name: name, vars: custom });
    persistPresets(presets);
    renderPresets();
}

export function deletePreset(index) {
    const presets = getPresets();
    presets.splice(index, 1);
    persistPresets(presets);
    renderPresets();
}

export function applyPreset(index) {
    const presets = getPresets();
    const preset = presets[index];
    if (!preset) return;
    config.set(THEME_KEY, 'custom');
    config.set(CUSTOM_THEME_KEY, preset.vars);
    CUSTOM_VAR_KEYS.forEach(k => {
        if (preset.vars[k]) {
            document.documentElement.style.setProperty(k, preset.vars[k]);
            const input = $('custom-' + k.replace('--', ''));
            if (input) input.value = preset.vars[k];
        }
    });
    document.querySelectorAll('.theme-swatch').forEach(el => el.classList.remove('active'));
    const presetSwatches = document.querySelectorAll('#presets-grid .theme-swatch');
    if (presetSwatches[index]) presetSwatches[index].classList.add('active');
    if (typeof window.saveConfig === 'function') window.saveConfig();
    import('./state.js').then(({ S }) => { S.waveformCache.clear(); import('./script.js').then(m => m.renderTimeline?.()); });
}

export function renderPresets() {
    const presets = getPresets();
    const list = $('presets-list');
    const grid = $('presets-grid');
    if (!list || !grid) return;
    if (presets.length === 0) { list.style.display = 'none'; return; }
    list.style.display = 'block';
    grid.innerHTML = '';
    presets.forEach((p, i) => {
        const swatch = document.createElement('div');
        swatch.className = 'theme-swatch';
        swatch.style.cursor = 'pointer';
        swatch.innerHTML = `
            <div class="theme-swatch-colors">
                <div class="theme-swatch-dot" style="background:${p.vars['--bg-dark'] || '#333'};"></div>
                <div class="theme-swatch-dot" style="background:${p.vars['--bg-panel'] || '#555'};"></div>
                <div class="theme-swatch-dot" style="background:${p.vars['--accent'] || '#aaa'};"></div>
            </div>
            <div class="theme-swatch-label" style="display:flex; align-items:center; gap:4px;">
                ${p.name}
                <span class="preset-delete-btn" data-delete-preset="${i}" style="font-size: calc(10px + var(--font-offset)); padding:0 2px; color:var(--text-muted); cursor:pointer; background:none; border:none; display:inline-flex; align-items:center; gap:3px;" title="Delete preset"><i class="fas fa-trash"></i><span class="preset-delete-text" style="display:none; color:#e74c3c; font-size: calc(10px + var(--font-offset)); white-space:nowrap;">Delete?</span></span>
            </div>
        `;
        swatch.addEventListener('click', (e) => {
            const delBtn = e.target.closest('[data-delete-preset]');
            if (delBtn) {
                e.stopPropagation();
                const textEl = delBtn.querySelector('.preset-delete-text');
                const iconEl = delBtn.querySelector('.fa-trash');
                if (delBtn.dataset.confirmed === 'true') {
                    deletePreset(i);
                } else {
                    delBtn.dataset.confirmed = 'true';
                    delBtn.style.color = '#e74c3c';
                    if (iconEl) iconEl.style.color = '#e74c3c';
                    if (textEl) textEl.style.display = 'inline';
                    setTimeout(() => {
                        delBtn.dataset.confirmed = 'false';
                        delBtn.style.color = '';
                        if (iconEl) iconEl.style.color = '';
                        if (textEl) textEl.style.display = 'none';
                    }, 3000);
                }
                return;
            }
            applyPreset(i);
        });
        grid.appendChild(swatch);
    });
}

export function initTheme() {
    const saved = config.get(THEME_KEY, 'aria');
    applyTheme(saved);
    // Only overlay custom CSS vars when the saved theme is 'custom'.
    // Otherwise, built-in presets would get clobbered by stale custom
    // color changes from a previous session.
    if (saved === 'custom') {
        const custom = config.get(CUSTOM_THEME_KEY, {});
        if (custom && typeof custom === 'object') {
            const root = document.documentElement;
            Object.entries(custom).forEach(([k, v]) => {
                if (k.startsWith('--') && v) root.style.setProperty(k, v);
            });
        }
    }
}

// ── Boot-time theme application ──
// Expose the theme apply functions so the inline boot script (which runs
// before the JS modules) can apply the saved theme as early as possible -
// before the loading screen paints with the Aria default colors.
if (typeof window !== 'undefined') {
    window.applyThemeImmediate = applyThemeImmediate;
    window.applyTheme = applyTheme;
}
// If the bridge already handed us config before this module ran, apply the
// saved theme immediately instead of waiting for bridge-ready.
if (typeof window !== 'undefined' && window._initialConfig) {
    const bootTheme = window._initialConfig[THEME_KEY] || window._initialConfig.theme;
    if (bootTheme) applyThemeImmediate(bootTheme);
}
