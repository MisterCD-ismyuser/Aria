import { $ } from '../../db.js';
import { applyScrollbar } from './scrollbar.js';
import { renderPresets, applyTheme, setCustomThemeVar, CUSTOM_VAR_KEYS, savePreset, getPresets } from '../../theme.js';
import { applyQuickCustomTheme } from './quick-theme.ts';
import { showManageModelsModal, saveConfig, AUTO_TIME_MODEL_KEY, AUTO_TIME_LANG_KEY } from '../../auto-time.js';
import { getBindings, saveBindings, resetBindings, ACTION_LABELS, ACTION_CATEGORIES, CATEGORY_LABELS, COMPATIBLE_GROUPS, formatCombo } from '../../keybindings.js';
import * as config from '../../config.js';
import { closeOnOutsideClick } from './modal-helpers.js';
import * as bridge from '../../bridge.js';
import { renderFolders, renderAudiobookFolders, renderCoverConflicts } from './library-manager.js';
import './cd-settings.ts';
import './file-associations-settings.ts';
import './diagnostics-settings.ts';
import { DEFAULT_APP_FONT, DEFAULT_APP_FONT_LABEL, appFontLabel, applyAppFont, normalizeAppFont } from './app-font.ts';

// ── Settings ──
if ($('btn-settings')) $('btn-settings').onclick = () => {
    $('settings-modal').style.display = 'flex';
    renderPresets();
    renderKeybinds();
    const ab = bridge.getAudiobookRoot();
    $('settings-audiobook-root').value = ab || '';
};

document.addEventListener('open-settings', () => {
    renderPresets();
    renderKeybinds();
    renderFolders();
    renderAudiobookFolders();
    renderCoverConflicts();
    const sel = $('album-art-setting');
    if (sel) {
        const customPath = config.get('album_art_custom_path', '');
        if (customPath) {
            sel.value = 'custom';
            const span = $('album-art-custom-path');
            if (span) { span.textContent = customPath; span.style.display = ''; }
        } else {
            const alongside = config.get('album_art_alongside', false);
            sel.value = alongside ? 'alongside' : 'app';
            const span = $('album-art-custom-path');
            if (span) span.style.display = 'none';
        }
    }
});

if ($('settings-close')) $('settings-close').onclick = () => $('settings-modal').style.display = 'none';
closeOnOutsideClick($('settings-modal'), () => { $('settings-modal').style.display = 'none'; });
if ($('settings-manage-models')) $('settings-manage-models').onclick = () => { $('settings-modal').style.display = 'none'; showManageModelsModal(); };

// ── Export Online Lyrics ──
if ($('settings-export-lyrics')) $('settings-export-lyrics').onclick = async () => {
    const btn = $('settings-export-lyrics');
    const titleEl = btn.querySelector('div > div:first-child');
    const descEl = btn.querySelector('div > div:last-child');
    const originalDesc = descEl ? descEl.textContent : '';
    btn.style.opacity = '0.5';
    btn.style.pointerEvents = 'none';
    titleEl.textContent = 'Exporting...';
    try {
        const raw = bridge.exportLyrics();
        const json = (raw && typeof raw.then === 'function') ? await raw : raw;
        const result = JSON.parse(json || '{}');
        titleEl.textContent = `Exported ${result.exported || 0} lyrics files (${result.skipped || 0} skipped, already exist)`;
    } catch (_) {
        titleEl.textContent = 'Export failed';
    }
    setTimeout(() => {
        titleEl.textContent = 'Export Online Lyrics to Files';
        if (descEl && originalDesc) descEl.textContent = originalDesc;
        btn.style.opacity = '';
        btn.style.pointerEvents = '';
        updateExportLyricsCount();
    }, 3000);
};

// ── Export Online Lyrics count ──
function updateExportLyricsCount() {
    const btn = $('settings-export-lyrics');
    if (!btn) return;
    const descEl = btn.querySelector('div > div:last-child');
    if (!descEl) return;
    const count = bridge.countUnexportedLyrics();
    if (count > 0) {
        descEl.textContent = `${count} cached online lyrics ready to export - writes sidecar files only where none exist`;
    } else {
        descEl.textContent = 'All cached online lyrics already have local files - nothing to export';
    }
}
document.addEventListener('open-settings', updateExportLyricsCount);

// ── Crossfade slider ──
const crossfadeSlider = $('settings-crossfade');
const crossfadeLabel = $('settings-crossfade-label');

if (crossfadeSlider && crossfadeLabel) {
    const updateLabel = (val) => {
        if (val === 0) crossfadeLabel.textContent = 'Instant';
        else if (val < 0) crossfadeLabel.textContent = 'Gap ' + Math.abs(val).toFixed(1) + 's';
        else crossfadeLabel.textContent = val.toFixed(1) + 's';
    };
    let _cfTimer = null;
    crossfadeSlider.addEventListener('input', () => {
        const v = parseFloat(crossfadeSlider.value);
        updateLabel(v);
        config.set('crossfade_seconds', v);
        // Throttle the bridge call so a drag doesn't spam setCrossfadeSeconds.
        if (_cfTimer) clearTimeout(_cfTimer);
        _cfTimer = setTimeout(() => { _cfTimer = null; bridge.setCrossfadeSeconds(v); }, 80);
    });
    document.addEventListener('open-settings', () => {
        const v = config.get('crossfade_seconds', 0);
        crossfadeSlider.value = v;
        updateLabel(v);
    });
    // Init on load
    const v = config.get('crossfade_seconds', 0);
    crossfadeSlider.value = v;
    updateLabel(v);
}

// ── Previous button restart toggle ──
const prToggle = $('settings-previous-restart');
if (prToggle) {
    prToggle.addEventListener('change', () => {
        config.set('previous_restart', prToggle.checked);
    });
    const populatePr = () => {
        prToggle.checked = config.get('previous_restart', false);
    };
    document.addEventListener('open-settings', populatePr);
    populatePr();
}

// ── Hide disliked songs toggle ──
const hbToggle = $('settings-hide-broken-heart');
if (hbToggle) {
    hbToggle.addEventListener('change', () => {
        config.set('hide_broken_heart', hbToggle.checked);
    });
    const populateHb = () => {
        hbToggle.checked = config.get('hide_broken_heart', false);
    };
    document.addEventListener('open-settings', populateHb);
    populateHb();
}

// ── Close to system tray ──
const ctToggle = $('settings-close-to-tray');
if (ctToggle) {
    ctToggle.addEventListener('change', () => {
        config.set('close_to_tray', ctToggle.checked);
        bridge.setCloseToTray(ctToggle.checked);
    });
    const populateCt = () => {
        ctToggle.checked = config.get('close_to_tray', false);
    };
    document.addEventListener('open-settings', populateCt);
    populateCt();
}

// ── Start on login ──
const slToggle = $('settings-start-on-login');
if (slToggle) {
    slToggle.addEventListener('change', () => {
        const enabled = slToggle.checked;
        config.set('start_on_login', enabled);
        bridge.setStartOnLogin(enabled).then((raw) => {
            let result = {};
            try { result = JSON.parse(raw || '{}'); } catch (_) {}
            if (!result.ok) {
                slToggle.checked = false;
                config.set('start_on_login', false);
            }
        });
    });
    const populateSl = () => {
        slToggle.checked = config.get('start_on_login', false);
    };
    document.addEventListener('open-settings', populateSl);
    populateSl();
}

// ── Play Now mode segmented control ──
const playNowSeg = document.getElementById('play-now-mode-seg');
if (playNowSeg) {
    const playNowBtns = playNowSeg.querySelectorAll('button[data-value]');
    playNowBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            config.set('play_now_mode', btn.dataset.value);
            playNowBtns.forEach(b => b.classList.toggle('active', b === btn));
        });
    });
    const populatePlayNow = () => {
        const mode = config.get('play_now_mode', 'insert');
        const activeVal = (mode === 'clear_queue') ? 'insert' : mode;
        playNowBtns.forEach(b => b.classList.toggle('active', b.dataset.value === activeVal));
    };
    document.addEventListener('open-settings', populatePlayNow);
    populatePlayNow();
}

// ── Auto overlay in visualizer ──
const aoToggle = $('settings-auto-overlay-in-viz');
if (aoToggle) {
    aoToggle.addEventListener('change', () => {
        config.set('auto_overlay_in_viz', aoToggle.checked);
    });
    const populateAo = () => {
        aoToggle.checked = config.get('auto_overlay_in_viz', true);
    };
    document.addEventListener('open-settings', populateAo);
    populateAo();
}

// ── Word Highlight style (Instant / Fill) ──
const whSolid = $('word-highlight-solid');
const whFill = $('word-highlight-fill');

const populateWordHighlight = () => {
    const style = config.get('word_highlight_style', 'solid');
    if (whSolid) whSolid.classList.toggle('active', style !== 'fill');
    if (whFill) whFill.classList.toggle('active', style === 'fill');
};
const setWordHighlight = (style) => {
    config.set('word_highlight_style', style);
    populateWordHighlight();
    document.dispatchEvent(new CustomEvent('word-highlight-style-changed'));
};
if (whSolid) whSolid.onclick = () => setWordHighlight('solid');
if (whFill) whFill.onclick = () => setWordHighlight('fill');
document.addEventListener('open-settings', populateWordHighlight);
populateWordHighlight();

// ── Word Pop (main / bg) + bg dim/shrink ──
const WORD_POP_KEYS = {
    main: 'word_pop_main',
    bg: 'word_pop_bg',
};
const WORD_POP_IDS = {
    main: { pop: 'word-pop-main-pop', bump: 'word-pop-main-bump', instant: 'word-pop-main-instant', none: 'word-pop-main-none' },
    bg: { pop: 'word-pop-bg-pop', bump: 'word-pop-bg-bump', instant: 'word-pop-bg-instant', none: 'word-pop-bg-none' },
};

const setWordPop = (key, val) => {
    config.set(key, val);
    populateWordPop();
    document.dispatchEvent(new CustomEvent('word-pop-settings-changed'));
};

const populateWordPop = () => {
    for (const [type, key] of Object.entries(WORD_POP_KEYS)) {
        const val = config.get(key, 'instant');
        for (const [mode, id] of Object.entries(WORD_POP_IDS[type])) {
            const btn = $(id);
            if (btn) btn.classList.toggle('active', val === mode);
        }
    }
    const dimCb = $('bg-dim-shrink');
    if (dimCb) dimCb.checked = config.get('bg_dim_shrink', true);
};

for (const [type, ids] of Object.entries(WORD_POP_IDS)) {
    const key = WORD_POP_KEYS[type];
    if ($(ids.pop)) $(ids.pop).onclick = () => setWordPop(key, 'pop');
    if ($(ids.bump)) $(ids.bump).onclick = () => setWordPop(key, 'bump');
    if ($(ids.instant)) $(ids.instant).onclick = () => setWordPop(key, 'instant');
    if ($(ids.none)) $(ids.none).onclick = () => setWordPop(key, 'none');
}

const bgDimCb = $('bg-dim-shrink');
if (bgDimCb) {
    bgDimCb.addEventListener('change', () => {
        config.set('bg_dim_shrink', bgDimCb.checked);
        document.dispatchEvent(new CustomEvent('word-pop-settings-changed'));
    });
}
document.addEventListener('open-settings', populateWordPop);
populateWordPop();

// ── Lyrics Scroll (Instant / Slide / Constant) ──
const SCROLL_IDS = { instant: 'lyrics-scroll-instant', slide: 'lyrics-scroll-slide', constant: 'lyrics-scroll-constant' };

const setLyricsScroll = (val) => {
    config.set('lyrics_scroll_mode', val);
    populateLyricsScroll();
    document.dispatchEvent(new CustomEvent('lyrics-scroll-changed'));
};

const populateLyricsScroll = () => {
    const val = config.get('lyrics_scroll_mode', 'instant');
    for (const [mode, id] of Object.entries(SCROLL_IDS)) {
        const btn = $(id);
        if (btn) btn.classList.toggle('active', val === mode);
    }
};

for (const [mode, id] of Object.entries(SCROLL_IDS)) {
    if ($(id)) $(id).onclick = () => setLyricsScroll(mode);
}
document.addEventListener('open-settings', populateLyricsScroll);
populateLyricsScroll();

// ── Monochrome emojis in lyrics ──
const emojiMonoToggle = $('settings-lyrics-emoji-mono');
if (emojiMonoToggle) {
    emojiMonoToggle.addEventListener('change', () => {
        config.set('lyrics_monochrome_emoji', emojiMonoToggle.checked);
        document.dispatchEvent(new CustomEvent('lyrics-emoji-mono-changed'));
    });
    const populateEmojiMono = () => {
        emojiMonoToggle.checked = config.get('lyrics_monochrome_emoji', false);
    };
    document.addEventListener('open-settings', populateEmojiMono);
    populateEmojiMono();
}

// ── Lyrics Translation (manual, editor-entered) ──
const transToggle = $('settings-lyrics-translate');

if (transToggle) {
    transToggle.addEventListener('change', () => {
        config.set('lyrics_translation_visible', transToggle.checked);
        // "Set all" - apply the flag to every song and refresh the current one.
        bridge.setAllLyricsTranslationVisible(transToggle.checked ? 1 : 0);
        import('../../src/ui/lyrics-overlay.ts').then(m => {
            if (typeof m.refreshTranslationVisibleState === 'function') m.refreshTranslationVisibleState();
        });
    });
}
const populateTranslation = () => {
    if (transToggle) transToggle.checked = config.get('lyrics_translation_visible', false);
};
document.addEventListener('open-settings', populateTranslation);
populateTranslation();

// ── Nudge sync with toolbar ──
const nsToggle = $('settings-nudge-sync-toolbar');
if (nsToggle) {
    nsToggle.addEventListener('change', () => {
        config.set('nudge_sync_toolbar', nsToggle.checked);
        updateNudgeKeybindLabels();
        renderKeybinds();
    });
    const populateNs = () => {
        nsToggle.checked = config.get('nudge_sync_toolbar', true);
        updateNudgeKeybindLabels();
    };
    document.addEventListener('open-settings', populateNs);
    populateNs();
}

// ── Sticky line-boundary edges ──
const stickyEdge = $('settings-sticky-edge-ms');
if (stickyEdge) {
    stickyEdge.addEventListener('change', () => {
        config.set('sticky_edge_ms', Math.max(0, parseInt(stickyEdge.value, 10) || 0));
    });
    const populateSticky = () => {
        stickyEdge.value = config.get('sticky_edge_ms', 100);
    };
    document.addEventListener('open-settings', populateSticky);
    populateSticky();
}

function getNudgeAmount() {
    if (config.get('nudge_sync_toolbar', true)) {
        return parseInt($('nudge-amount').value) || 100;
    }
    return config.get('nudge_amount', 100);
}

function updateNudgeKeybindLabels() {
    const amt = getNudgeAmount();
    ACTION_LABELS.nudge_back = `Nudge -${amt}ms`;
    ACTION_LABELS.nudge_forward = `Nudge +${amt}ms`;
}

// Also update labels when toolbar nudge amount changes
const toolbarNudge = $('nudge-amount');
if (toolbarNudge) {
    toolbarNudge.addEventListener('input', () => {
        if (config.get('nudge_sync_toolbar', true)) {
            updateNudgeKeybindLabels();
        }
    });
}

// Export for use in editing.js
export { getNudgeAmount };

const showSettingsToast = (msg) => {
    var toast = document.createElement('div');
    toast.textContent = msg;
    toast.style.cssText = 'position:fixed; top:50%; left:50%; transform:translate(-50%,-50%); background:var(--bg-panel); color:var(--text-main); border:1px solid var(--border); border-radius:6px; padding:8px 16px; font-size: calc(13px + var(--font-offset)); z-index:99999; box-shadow:0 2px 8px rgba(0,0,0,0.3);';
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 2500);
};

if ($('settings-reset-auto-time')) $('settings-reset-auto-time').onclick = () => {
    $('settings-modal').style.display = 'none';
    $('reset-confirm-modal').style.display = 'flex';
};
if ($('reset-confirm-close')) $('reset-confirm-close').onclick = () => $('reset-confirm-modal').style.display = 'none';
if ($('reset-confirm-cancel')) $('reset-confirm-cancel').onclick = () => $('reset-confirm-modal').style.display = 'none';
if ($('reset-confirm-ok')) $('reset-confirm-ok').onclick = () => {
    $('reset-confirm-ok').disabled = true;
    // Clear the saved model/language/demucs preferences too, so the next
    // Auto-Time open picks fresh hardware-appropriate defaults (a stale
    // CPU-picked model would otherwise stick after a reinstall).
    config.set(AUTO_TIME_MODEL_KEY, '');
    config.set(AUTO_TIME_LANG_KEY, '');
    config.set('demucs_model', '');
    config.set('demucs_enabled', true);
    config.set('installed_variant', '');
    config.set('auto_time_force_setup', true);
    saveConfig();
    showSettingsToast('Uninstalling Auto-Time dependencies...');
    bridge.uninstallAutoTimePackages();
    bridge.onAutoTimeUninstallDone((jsonStr) => {
        $('reset-confirm-ok').disabled = false;
        var res = {};
        try { res = JSON.parse(jsonStr); } catch (_) {}
        $('reset-confirm-modal').style.display = 'none';
        showSettingsToast(res.status === 'ok' ? 'Auto-Time dependencies uninstalled' : 'Uninstall failed: ' + (res.message || 'unknown error'));
    });
};

// ── Auto-Time memory / CPU settings ──
(function initAutoTimeMemorySettings() {
    const memSel = $('settings-auto-time-memory-limit');
    const thrSel = $('settings-auto-time-cpu-threads');
    const warn = $('settings-auto-time-memory-warning');

    function refreshWarning() {
        if (!warn || !memSel) return;
        const v = parseInt(memSel.value, 10);
        if (v > 0 && v < 4096) {
            warn.style.display = 'block';
            warn.style.color = '#faad14';
            warn.textContent = 'A limit this low may be too small to finish, even after Auto-Time reduces its memory use. The rest of Aria stays safe.';
        } else if (v === -1) {
            warn.style.display = 'block';
            warn.style.color = 'var(--text-muted)';
            warn.textContent = 'Unlimited: Auto-Time may use all available RAM and the system could run out of memory.';
        } else {
            warn.style.display = 'none';
        }
    }

    function loadAutoTimeMemorySettings() {
        if (memSel) memSel.value = String(config.get('auto_time_memory_limit_mb', 0));
        if (thrSel) thrSel.value = String(config.get('auto_time_cpu_threads', 0));
        refreshWarning();
    }

    if (memSel) {
        memSel.addEventListener('change', function() {
            config.set('auto_time_memory_limit_mb', parseInt(this.value, 10));
            saveConfig();
            refreshWarning();
        });
    }
    if (thrSel) {
        thrSel.addEventListener('change', function() {
            config.set('auto_time_cpu_threads', parseInt(this.value, 10));
            saveConfig();
        });
    }
    document.addEventListener('open-settings', loadAutoTimeMemorySettings);
    loadAutoTimeMemorySettings();
})();

// ── Theme Picker ──
document.querySelectorAll('.theme-swatch').forEach(el => {
    el.addEventListener('click', () => applyTheme(el.dataset.theme));
});
const quickBg = document.getElementById('custom-bg-dark');
const quickAccent = document.getElementById('custom-accent');
const applyQuickTheme = () => {
    if (quickBg && quickAccent) applyQuickCustomTheme(quickBg.value, quickAccent.value);
};
if (quickBg) quickBg.addEventListener('input', applyQuickTheme);
if (quickAccent) quickAccent.addEventListener('input', applyQuickTheme);
CUSTOM_VAR_KEYS.forEach(k => {
    if (k === '--bg-dark' || k === '--accent') return;
    const input = document.getElementById('custom-' + k.replace('--', ''));
    if (input) input.addEventListener('input', () => setCustomThemeVar(k, input.value));
});
const advancedToggle = document.getElementById('custom-theme-advanced-toggle');
const advancedPanel = document.getElementById('custom-theme-advanced');
if (advancedToggle && advancedPanel) {
    advancedToggle.addEventListener('click', () => {
        const open = advancedPanel.style.display === 'none' || !advancedPanel.style.display;
        advancedPanel.style.display = open ? 'block' : 'none';
        advancedToggle.innerHTML = open
            ? '<i class="fas fa-sliders" style="margin-right:4px;"></i> Hide advanced colors'
            : '<i class="fas fa-sliders" style="margin-right:4px;"></i> Advanced colors';
    });
}
const shadowToggle = document.getElementById('custom-text-shadow');
if (shadowToggle) {
    shadowToggle.addEventListener('change', () => {
        setCustomThemeVar('--text-shadow', shadowToggle.checked ? '0 1px 2px rgba(0,0,0,0.5)' : 'none');
    });
}
if ($('save-preset-btn')) $('save-preset-btn').onclick = () => {
    const nameInput = $('preset-name-input');
    const name = (nameInput.value || '').trim();
    if (!name) { showSettingsToast('Please input a name'); nameInput.focus(); return; }
    const exists = getPresets().some(p => (p.name || '').trim().toLowerCase() === name.toLowerCase());
    if (exists) { showSettingsToast('There is already a theme with that name'); return; }
    savePreset(name);
    showSettingsToast('Saved as ' + name);
    nameInput.value = '';
};
renderPresets();

// ── Keybind Editor ──
export function renderKeybinds() {
    const list = $('keybinds-list');
    if (!list) return;
    list.innerHTML = '';
    const bindings = getBindings();
    for (const [catKey, catLabel] of Object.entries(CATEGORY_LABELS)) {
        const header = document.createElement('div');
        header.textContent = catLabel;
        header.style.cssText = 'font-weight:600; font-size:calc(12px + var(--font-offset)); color:var(--accent); text-transform:uppercase; letter-spacing:0.5px; padding:8px 0 4px; margin-top:4px;';
        list.appendChild(header);
        for (const [action, combo] of Object.entries(bindings)) {
            if (ACTION_CATEGORIES[action] !== catKey) continue;
            let label = ACTION_LABELS[action] || action;
            const row = document.createElement('div');
            row.style.cssText = 'display:flex; justify-content:space-between; align-items:center; padding:4px 0; border-bottom:1px solid var(--border);';
            if (action === 'seek_back') {
                const sv = config.get('seek_time_back', 2);
                row.innerHTML = `
                    <span style="font-size: calc(12px + var(--font-offset)); color:var(--text-muted);">Seek Back <input type="number" data-seek="back" class="seek-time-inline" value="${sv}" min="1" max="30" step="1" style="width:35px; padding:1px 2px; background:var(--bg-dark); border:1px solid var(--border); border-radius:3px; color:var(--text-main); font-size:calc(11px + var(--font-offset)); font-family:monospace; text-align:center;"> s</span>
                    <button class="btn keybind-record-btn" data-action="${action}" style="padding:3px 10px; font-size: calc(11px + var(--font-offset)); font-family:monospace; min-width:80px; text-align:center; cursor:pointer;">${formatCombo(combo)}</button>
                `;
            } else if (action === 'seek_forward') {
                const sv = config.get('seek_time_forward', 2);
                row.innerHTML = `
                    <span style="font-size: calc(12px + var(--font-offset)); color:var(--text-muted);">Seek Forward <input type="number" data-seek="forward" class="seek-time-inline" value="${sv}" min="1" max="30" step="1" style="width:35px; padding:1px 2px; background:var(--bg-dark); border:1px solid var(--border); border-radius:3px; color:var(--text-main); font-size:calc(11px + var(--font-offset)); font-family:monospace; text-align:center;"> s</span>
                    <button class="btn keybind-record-btn" data-action="${action}" style="padding:3px 10px; font-size: calc(11px + var(--font-offset)); font-family:monospace; min-width:80px; text-align:center; cursor:pointer;">${formatCombo(combo)}</button>
                `;
            } else {
                row.innerHTML = `
                    <span style="font-size: calc(12px + var(--font-offset)); color:var(--text-muted);">${label}</span>
                    <button class="btn keybind-record-btn" data-action="${action}" style="padding:3px 10px; font-size: calc(11px + var(--font-offset)); font-family:monospace; min-width:80px; text-align:center; cursor:pointer;">${formatCombo(combo)}</button>
                `;
            }
            list.appendChild(row);
        }
    }
    list.querySelectorAll('.keybind-record-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const action = btn.dataset.action;
            btn.textContent = 'Press keys...';
            btn.classList.add('recording');
            const combo = await new Promise(resolve => {
                const handler = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.key === 'Escape') {
                        document.removeEventListener('keydown', handler, true);
                        btn.textContent = formatCombo(bindings[action]);
                        btn.classList.remove('recording');
                        resolve(null);
                        return;
                    }
                    const parts = [];
                    if (e.ctrlKey || e.metaKey) parts.push('mod');
                    if (e.shiftKey) parts.push('shift');
                    if (e.altKey) parts.push('alt');
                    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
                    parts.push(e.key);
                    document.removeEventListener('keydown', handler, true);
                    btn.classList.remove('recording');
                    resolve(parts.join('+'));
                };
                document.addEventListener('keydown', handler, true);
            });
            if (combo) {
                const existing = Object.entries(bindings).find(([k, v]) =>
                    v.toLowerCase() === combo.toLowerCase() && k !== action && !COMPATIBLE_GROUPS.has(k)
                );
                if (existing) {
                    btn.textContent = formatCombo(bindings[action]);
                    const el = document.createElement('div');
                    el.textContent = `This key is already bound to "${ACTION_LABELS[existing[0]] || existing[0]}".`;
                    el.className = 'aria-toast';
                    document.body.appendChild(el);
                    setTimeout(() => el.remove(), 2500);
                    return;
                }
                bindings[action] = combo;
                saveBindings(bindings);
                btn.textContent = formatCombo(combo);
                saveConfig();
            } else {
                btn.textContent = formatCombo(bindings[action]);
            }
        });
    });
}
// Seek time inputs (inline in seek keybinds)
document.addEventListener('change', (e) => {
    const input = e.target.closest('.seek-time-inline');
    if (input) {
        const v = parseInt(input.value);
        if (!isNaN(v) && v >= 1) {
            const key = input.dataset.seek === 'forward' ? 'seek_time_forward' : 'seek_time_back';
            config.set(key, v);
        }
    }
});

if ($('settings-reset-keybinds')) $('settings-reset-keybinds').onclick = () => {
    resetBindings();
    renderKeybinds();
    saveConfig();
};

// ── Visible Columns (Tracks settings) ──
// Renders a drag-to-reorder list of checkboxes in Library → Tracks → Visible Columns.
// ── View Settings (Card Size + Application Font) ──

const SIZE_LABELS = ['Small', 'Medium', 'Large'];
const CARD_WIDTHS = [0, 130, 170, 260];
const CARD_MAX_WIDTHS = [0, 160, 220, 340];
const COMPACT_CARD_WIDTHS = [0, 200, 260, 400];
const COMPACT_CARD_MAX_WIDTHS = [0, 260, 340, 520];
const COMPACT_CARD_HEIGHTS = [0, 80, 90, 100];
const COMPACT_COVER_SIZES = [0, 48, 58, 68];

export function layoutGrids() {
    const v = parseInt(config.get('card_size', 2), 10);
    const minW = CARD_WIDTHS[v] || 160;
    const maxW = CARD_MAX_WIDTHS[v] || 260;
    const compactMinW = COMPACT_CARD_WIDTHS[v] || 250;
    const compactMaxW = COMPACT_CARD_MAX_WIDTHS[v] || 360;
    const compactH = COMPACT_CARD_HEIGHTS[v] || 80;
    document.documentElement.style.setProperty('--compact-card-h', compactH + 'px');
    const compactCover = COMPACT_COVER_SIZES[v] || 48;
    document.documentElement.style.setProperty('--compact-cover-size', compactCover + 'px');

    let changed = false;
    document.querySelectorAll('.artist-grid, .album-grid').forEach(g => {
        const gap = 12;
        const style = getComputedStyle(g);
        const avail = g.clientWidth
            - (parseFloat(style.paddingLeft) || 0)
            - (parseFloat(style.paddingRight) || 0);
        if (!avail) return;
        const maxCols = Math.floor((avail + gap) / (minW + gap));
        const cols = Math.max(1, maxCols);
        const raw = (avail - (cols - 1) * gap) / cols;
        const cardW = Math.min(maxW, Math.max(minW, Math.round(raw)));
        const template = `repeat(${cols}, ${cardW}px)`;
        if (g.style.gridTemplateColumns !== template) {
            g.style.gridTemplateColumns = template;
            changed = true;
        }
    });

    document.querySelectorAll('.track-card-grid').forEach(g => {
        const gap = 6;
        const style = getComputedStyle(g);
        const avail = g.clientWidth
            - (parseFloat(style.paddingLeft) || 0)
            - (parseFloat(style.paddingRight) || 0);
        if (!avail) return;
        const maxCols = Math.floor((avail + gap) / (compactMinW + gap));
        const cols = Math.max(1, maxCols);
        const raw = (avail - (cols - 1) * gap) / cols;
        const cardW = Math.min(compactMaxW, Math.max(compactMinW, Math.round(raw)));
        const template = `repeat(${cols}, ${cardW}px)`;
        if (g.style.gridTemplateColumns !== template) {
            g.style.gridTemplateColumns = template;
            changed = true;
        }
    });
    if (changed) document.dispatchEvent(new Event('grid-layout-updated'));
}

let _gridResizeTimer;
function applyCardSize(value) {
    const v = parseInt(value, 10);
    document.documentElement.style.setProperty('--card-min-w', (CARD_WIDTHS[v] || 160) + 'px');
    document.documentElement.style.setProperty('--card-max-w', (CARD_MAX_WIDTHS[v] || 260) + 'px');
    document.documentElement.style.setProperty('--compact-card-min-w', (COMPACT_CARD_WIDTHS[v] || 250) + 'px');
    document.documentElement.style.setProperty('--compact-card-max-w', (COMPACT_CARD_MAX_WIDTHS[v] || 360) + 'px');
    layoutGrids();
    document.dispatchEvent(new Event('card-size-changed'));
    clearTimeout(_gridResizeTimer);
    _gridResizeTimer = setTimeout(layoutGrids, 50);

    import('./home-ui.js').then(m => {
        if (typeof m.refreshMostPlayedCards === 'function') {
            m.refreshMostPlayedCards();
        }
        if (typeof m.refreshRecentlyPlayedCards === 'function') {
            m.refreshRecentlyPlayedCards();
        }
        if (typeof m.refreshExploreCards === 'function') {
            m.refreshExploreCards();
        }
        if (typeof m.refreshFavoriteSongsCards === 'function') {
            m.refreshFavoriteSongsCards();
        }
        if (typeof m.refreshFavoriteStationsCards === 'function') {
            m.refreshFavoriteStationsCards();
        }
        if (typeof m.refreshMoodCards === 'function') {
            m.refreshMoodCards();
        }
        if (typeof m.refreshBannerSize === 'function') {
            m.refreshBannerSize();
        }
    }).catch(() => {});
}

function applyFontOffset(value) {
    document.documentElement.style.setProperty('--font-offset', value + 'px');
}

function initViewSettings() {
    const cardSizeSlider = document.getElementById('settings-card-size');
    const cardSizeLabel = document.getElementById('settings-card-size-label');
    if (cardSizeSlider && cardSizeLabel) {
        const savedSize = config.get('card_size', 2);
        cardSizeSlider.value = savedSize;
        cardSizeLabel.textContent = SIZE_LABELS[savedSize - 1];
        applyCardSize(savedSize);

        cardSizeSlider.addEventListener('input', () => {
            const v = parseInt(cardSizeSlider.value, 10);
            cardSizeLabel.textContent = SIZE_LABELS[v - 1];
            config.set('card_size', v);
            applyCardSize(v);
        });
    }

    const fontOffsetSlider = document.getElementById('settings-font-offset');
    const fontOffsetLabel = document.getElementById('settings-font-offset-label');
    if (fontOffsetSlider && fontOffsetLabel) {
        const savedOffset = config.get('font_offset', 0);
        fontOffsetSlider.value = savedOffset;
        fontOffsetLabel.textContent = (savedOffset >= 0 ? '+' : '') + savedOffset + 'px';
        applyFontOffset(savedOffset);

        fontOffsetSlider.addEventListener('input', () => {
            const v = parseInt(fontOffsetSlider.value, 10);
            fontOffsetLabel.textContent = (v >= 0 ? '+' : '') + v + 'px';
            config.set('font_offset', v);
            applyFontOffset(v);
        });
    }

    const topSongsSlider = document.getElementById('settings-top-songs-count');
    const topSongsLabel = document.getElementById('settings-top-songs-count-label');
    if (topSongsSlider && topSongsLabel) {
        const savedCount = config.get('top_songs_count', 5);
        topSongsSlider.value = savedCount;
        topSongsLabel.textContent = savedCount;

        topSongsSlider.addEventListener('input', () => {
            const v = parseInt(topSongsSlider.value, 10);
            topSongsLabel.textContent = v;
            config.set('top_songs_count', v);
        });
    }

    const fontSelect = document.getElementById('settings-app-font');
    const fontDropdown = document.getElementById('settings-font-dropdown');
    if (fontSelect && fontDropdown) {
        fontDropdown.style.display = 'none';
        // Only update the display name - click handlers are wired once below
        const savedFont = normalizeAppFont(config.get('app_font', DEFAULT_APP_FONT));
        fontSelect.textContent = appFontLabel(savedFont);
    }

    const hoverControls = document.getElementById('settings-hover-controls');
    if (hoverControls) {
        hoverControls.checked = config.get('hover_controls_cards', false);
        hoverControls.addEventListener('change', () => {
            const prev = config.get('hover_controls_cards', false);
            config.set('hover_controls_cards', hoverControls.checked);
            if (prev !== hoverControls.checked) {
                document.dispatchEvent(new Event('hover-controls-changed'));
            }
        });
    }
}

// ── One-time font dropdown wiring (runs once at module init) ──
function _wireFontDropdown() {
    const fontSelect = document.getElementById('settings-app-font');
    const fontDropdown = document.getElementById('settings-font-dropdown');
    if (!fontSelect || !fontDropdown) return;

    // Populate font list from backend
    const raw = bridge.getSystemFonts();
    const json = (raw && typeof raw.then === 'function') ? raw : Promise.resolve(raw);
    Promise.resolve(json).then((fontsJson) => {
        try {
            const fonts = JSON.parse(fontsJson || '[]');
            const unique = [...new Set(fonts)].sort();
            const savedFont = normalizeAppFont(config.get('app_font', DEFAULT_APP_FONT));

            const listHTML = ['<div style="max-height:260px; overflow-y:auto; overflow-x:hidden;" id="settings-font-list">'];
            listHTML.push(`<div data-value="${DEFAULT_APP_FONT}" style="padding:6px 12px; cursor:pointer; font-size: calc(14px + var(--font-offset)); color:var(--text-main);${savedFont === DEFAULT_APP_FONT ? ' background:var(--bg-panel-hover);' : ''}">${DEFAULT_APP_FONT_LABEL} (Default)</div>`);
            listHTML.push(`<div data-value="default" style="padding:6px 12px; cursor:pointer; font-size: calc(14px + var(--font-offset)); color:var(--text-main);${savedFont === 'default' ? ' background:var(--bg-panel-hover);' : ''}">System Default</div>`);
            for (const font of unique) {
                if (['sans', 'serif', 'cursive', 'fantasy', 'monospace', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace'].includes(font.toLowerCase())) continue;
                const val = font.toLowerCase().replace(/\s+/g, '-');
                const sel = val === savedFont ? ' background:var(--bg-panel-hover);' : '';
                listHTML.push(`<div data-value="${val}" style="padding:6px 12px; cursor:pointer; font-size: calc(14px + var(--font-offset)); color:var(--text-main);${sel}">${font}</div>`);
            }
            listHTML.push('</div>');
            fontDropdown.innerHTML = listHTML.join('');

            applyScrollbar(document.getElementById('settings-font-list'), fontDropdown);
        } catch (_) {}
    });

    // Event delegation - one handler, never duplicated
    fontDropdown.addEventListener('click', (e) => {
        const item = e.target.closest('[data-value]');
        if (!item) return;
        e.stopPropagation();
        const v = item.dataset.value;
        config.set('app_font', v);
        fontSelect.textContent = appFontLabel(v);
        applyAppFont(v);
        fontDropdown.style.display = 'none';
    });

    // Hover highlight via delegation
    fontDropdown.addEventListener('mouseover', (e) => {
        const item = e.target.closest('[data-value]');
        if (item) item.style.background = 'var(--bg-panel-hover)';
    });
    fontDropdown.addEventListener('mouseout', (e) => {
        const item = e.target.closest('[data-value]');
        if (item && item.dataset.value !== normalizeAppFont(config.get('app_font', DEFAULT_APP_FONT))) item.style.background = '';
    });

    // Toggle dropdown
    fontSelect.addEventListener('click', (e) => {
        e.stopPropagation();
        if (fontDropdown.style.display === 'block') { fontDropdown.style.display = 'none'; return; }
        const rect = fontSelect.getBoundingClientRect();
        fontDropdown.style.display = 'block';
        fontDropdown.style.position = 'fixed';
        fontDropdown.style.left = rect.left + 'px';
        fontDropdown.style.minWidth = rect.width + 'px';
        fontDropdown.style.bottom = (window.innerHeight - rect.top + 4) + 'px';
        fontDropdown.style.top = 'auto';
    });

    closeOnOutsideClick(fontDropdown, () => { fontDropdown.style.display = 'none'; });
}

// Apply saved settings on load - config is loaded in bridge-ready handler
document.addEventListener('bridge-ready', () => {
    applyCardSize(config.get('card_size', 2));
    applyFontOffset(config.get('font_offset', 0));
    applyAppFont(config.get('app_font', DEFAULT_APP_FONT));
    _wireFontDropdown();
    let _resizeTimer;
    window.addEventListener('resize', () => {
        clearTimeout(_resizeTimer);
        _resizeTimer = setTimeout(layoutGrids, 100);
    });
    const _gridObserver = new MutationObserver(() => { layoutGrids(); });
    _gridObserver.observe(document.body, { childList: true, subtree: true });
}, { once: true });


// ── Audiobook: Collapse queue in reader toggle ──
const cqToggle = document.getElementById('audiobook-collapse-queue');
if (cqToggle) {
    cqToggle.addEventListener('change', () => {
        config.set('audiobook_collapse_queue', cqToggle.checked);
        // Directly apply/remove collapse if reader is open
        const np = document.querySelector('.now-playing-panel');
        if (np) {
            if (cqToggle.checked) {
                np.classList.add('reader-queue-collapsed');
            } else {
                np.classList.remove('reader-queue-collapsed', 'active-panel');
            }
        }
    });
    const populateCq = () => {
        cqToggle.checked = config.get('audiobook_collapse_queue', true);
    };
    document.addEventListener('open-settings', populateCq);
    populateCq();
}

// ── Audiobook: Bookmark-only restore toggle ──
const boToggle = document.getElementById('audiobook-bookmark-only');
if (boToggle) {
    boToggle.addEventListener('change', () => {
        config.set('audiobook_bookmark_only', boToggle.checked);
    });
    const populateBo = () => {
        boToggle.checked = config.get('audiobook_bookmark_only', false);
    };
    document.addEventListener('open-settings', populateBo);
    populateBo();
}

document.addEventListener('open-settings', initViewSettings);

// ── Home Page Sections (drag-reorder, checkbox toggle) ──
const HOME_SECTION_NAMES = {
    banner: 'Featured Banner',
    favorite_songs: 'Favorite Songs',
    recently_played: 'Recently Played',
    most_played: 'Most Played',
    rediscover: 'Rediscover',
    explore: 'Explore',
    moods: 'Moods',
    favorite_stations: 'Favorite Stations',
};

const HOME_SECTION_DEFAULTS = ['banner', 'recently_played', 'most_played', 'rediscover', 'explore', 'moods', 'favorite_songs', 'favorite_stations'];

function saveListOrder(list) {
    var allItems = Array.from(list.querySelectorAll('[data-section-id]')).map(function(el) {
        var cb = el.querySelector('input[type="checkbox"]');
        return { id: el.dataset.sectionId, visible: cb && cb.checked };
    });
    var allIds = allItems.map(function(i) { return i.id; });
    var ordered = allItems.filter(function(i) { return i.visible; }).map(function(i) { return i.id; });
    config.set('home_sections_all', allIds);
    config.set('home_sections', ordered);
    document.dispatchEvent(new CustomEvent('home-sections-reordered', { detail: ordered }));
}

function buildHomeSectionsList() {
    var list = document.getElementById('home-sections-list');
    if (!list) return;
    var visibleArr = config.get('home_sections', HOME_SECTION_DEFAULTS);
    var visible = {};
    visibleArr.forEach(function(id) { visible[id] = true; });

    var allOrdered = config.get('home_sections_all', null);
    if (!allOrdered) {
        allOrdered = HOME_SECTION_DEFAULTS.slice();
    } else {
        var missing = [];
        HOME_SECTION_DEFAULTS.forEach(function(id) {
            if (allOrdered.indexOf(id) === -1) missing.push(id);
        });
        allOrdered = allOrdered.concat(missing);
    }

    list.innerHTML = '';
    var fragment = document.createDocumentFragment();

    allOrdered.forEach(function(id) {
        var label = HOME_SECTION_NAMES[id] || id;
        var row = document.createElement('div');
        row.style.cssText = 'display:flex; align-items:center; gap:8px; padding:6px 8px; background:var(--bg-dark); border:1px solid var(--border); border-radius:4px; cursor:grab;';
        row.dataset.sectionId = id;
        row.draggable = true;

        row.innerHTML =
            '<span style="color:var(--text-muted); font-size:calc(11px + var(--font-offset));"><i class="fas fa-grip-vertical"></i></span>' +
            '<input type="checkbox" style="cursor:pointer; margin:0;" ' + (visible[id] ? 'checked' : '') + '>' +
            '<span style="font-size:calc(13px + var(--font-offset)); color:var(--text-main); flex:1;">' + label + '</span>';

        row.querySelector('input').addEventListener('change', function() {
            var allItems = Array.from(list.querySelectorAll('[data-section-id]')).map(function(el) {
                var cb = el.querySelector('input[type="checkbox"]');
                return { id: el.dataset.sectionId, visible: cb && cb.checked };
            });
            config.set('home_sections_all', allItems.map(function(i) { return i.id; }));
            var ordered = allItems.filter(function(i) { return i.visible; }).map(function(i) { return i.id; });
            config.set('home_sections', ordered);
            document.dispatchEvent(new CustomEvent('home-sections-visibility-changed'));
            buildHomeSectionsList();
        });

        row.addEventListener('dragstart', function(e) {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', id);
            window._dragSourceId = id;
            window._dragDropped = false;
            window._dragDropTarget = null;
            row.style.opacity = '0.4';
        });
        row.addEventListener('dragend', function() {
            // If drop didn't fire (Qt WebEngine quirk), apply reorder from dragover state
            if (!window._dragDropped && window._dragSourceId && window._dragDropTarget) {
                var srcId = window._dragSourceId;
                var srcRow = list.querySelector('[data-section-id="' + srcId + '"]');
                var tgtRow = window._dragDropTarget;
                if (srcRow && tgtRow) {
                    // Determine insert position from indicator
                    var ind = document.getElementById('drag-indicator');
                    if (ind && ind.parentNode === list) {
                        var ref = ind.nextSibling;
                        list.insertBefore(srcRow, ref);
                    }
                    saveListOrder(list);
                    buildHomeSectionsList();
                }
            }
            window._dragSourceId = null;
            window._dragDropped = false;
            window._dragDropTarget = null;
            row.style.opacity = '';
            var ind = document.getElementById('drag-indicator');
            if (ind) ind.style.display = 'none';
        });
        row.addEventListener('dragenter', function(e) { e.preventDefault(); });
        row.addEventListener('dragover', function(e) { e.preventDefault(); });

        fragment.appendChild(row);
    });

    list.appendChild(fragment);

    // Rebuild list whenever config changes (belt-and-suspenders)
    if (!list._reorderListener) {
        list._reorderListener = true;
        document.addEventListener('home-sections-reordered', function() {
            buildHomeSectionsList();
        });
    }

    // Drag indicator line
    if (!document.getElementById('drag-indicator')) {
        var ind = document.createElement('div');
        ind.id = 'drag-indicator';
        ind.style.cssText = 'height:2px; background:var(--accent); border-radius:1px; pointer-events:none; display:none; flex-shrink:0; margin:0 0;';
        list.appendChild(ind);
    }

    // Container-level DnD (library-mini.ts pattern for Qt WebEngine)
    if (!list._dndBound) {
        list._dndBound = true;

        list.addEventListener('dragenter', function(e) { e.preventDefault(); });

        list.addEventListener('dragover', function(e) {
            e.preventDefault();
            if (!window._dragSourceId) return;
            e.dataTransfer.dropEffect = 'move';
            var ind = document.getElementById('drag-indicator');
            if (!ind) return;
            var rows = Array.from(list.querySelectorAll('[data-section-id]'));
            var best = null;
            var bestDist = Infinity;
            for (var i = 0; i < rows.length; i++) {
                var rect = rows[i].getBoundingClientRect();
                var mid = rect.top + rect.height / 2;
                var dist = Math.abs(e.clientY - mid);
                if (dist < bestDist) { bestDist = dist; best = rows[i]; }
            }
            if (best) {
                var rect = best.getBoundingClientRect();
                var mid = rect.top + rect.height / 2;
                if (e.clientY < mid) {
                    list.insertBefore(ind, best);
                } else {
                    list.insertBefore(ind, best.nextSibling);
                }
                ind.style.display = '';
                window._dragDropTarget = best;
            }
        });

        list.addEventListener('drop', function(e) {
            e.preventDefault();
            window._dragDropped = true;
            var ind = document.getElementById('drag-indicator');
            if (ind) ind.style.display = 'none';
            var srcId = window._dragSourceId;
            window._dragSourceId = null;
            window._dragDropTarget = null;
            if (!srcId) return;
            var srcRow = list.querySelector('[data-section-id="' + srcId + '"]');
            if (!srcRow) return;
            var ref = ind && ind.parentNode === list ? ind.nextSibling : null;
            list.insertBefore(srcRow, ref);
            saveListOrder(list);
            buildHomeSectionsList();
        });

        list.addEventListener('dragleave', function(e) {
            var ind = document.getElementById('drag-indicator');
            if (!ind) return;
            if (!list.contains(e.relatedTarget)) {
                ind.style.display = 'none';
            }
        });
    }
}

document.addEventListener('open-settings', buildHomeSectionsList);

// ── About tab: View Attributions (modal with static content) ──
const openThanksBtn = document.getElementById('settings-open-thanks');
const thanksModal = document.getElementById('thanks-modal');
if (openThanksBtn && thanksModal) {
    let scrollbarApplied = false;
    const closeThanks = () => { thanksModal.style.display = 'none'; };
    openThanksBtn.addEventListener('click', () => {
        thanksModal.style.display = 'flex';
        if (!scrollbarApplied) {
            applyScrollbar(document.getElementById('thanks-modal-content'));
            scrollbarApplied = true;
        }
    });
    document.getElementById('thanks-close')?.addEventListener('click', closeThanks);
    closeOnOutsideClick(thanksModal, closeThanks);
}

// ── About tab: View License (opens a modal) ──
const openLicenseBtn = document.getElementById('settings-open-license');
const licenseModal = document.getElementById('license-modal');
const licenseContent = document.getElementById('license-modal-content');
if (openLicenseBtn && licenseModal && licenseContent) {
    let licenseLoaded = false;
    const closeLicense = () => { licenseModal.style.display = 'none'; };
    openLicenseBtn.addEventListener('click', () => {
        licenseModal.style.display = 'flex';
        if (licenseLoaded) return;
        bridge.getLicense().then((text) => {
            licenseContent.textContent = text || 'LICENSE not found.';
            licenseLoaded = true;
            applyScrollbar(licenseContent);
        });
    });
    document.getElementById('license-close')?.addEventListener('click', closeLicense);
    closeOnOutsideClick(licenseModal, closeLicense);
}

// ── About tab: app version (single source: app.__version__, shown as "vX.Y.Z") ──
document.addEventListener('open-settings', () => {
    bridge.getAppVersion().then((v) => {
        const el = document.getElementById('about-version');
        if (el) el.textContent = v ? `v${v}` : '';
    });
});
