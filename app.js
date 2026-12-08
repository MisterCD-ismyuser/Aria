// ── App Entry Point ──
// Single entry point for the SPA.

import '@fortawesome/fontawesome-free/css/all.min.css';

// Global catch-all for early errors (suppress benign ResizeObserver loop warnings)
window.addEventListener('error', function(e) {
    if (e.message && e.message.includes('ResizeObserver loop')) return;
    console.log("[aria-player] GLOBAL CATCH:", e.message, "file:", e.filename, "line:", e.lineno, "col:", e.colno);
});

// Suppress default browser context menu (back/forward/reload/etc.)
document.addEventListener('contextmenu', (e) => e.preventDefault());

// Range sliders keep focus after being clicked/dragged, which makes the global
// keydown handler (editing.js) swallow every subsequent app hotkey until the
// slider is blurred. Release focus as soon as a slider interaction commits.
document.addEventListener('change', (e) => {
    const t = e.target;
    if (t && t.tagName === 'INPUT' && t.type === 'range') t.blur();
}, true);

// ── Zoom Level Indicator ──
// Called from Python when the Qt WebEngine zoom factor changes (Ctrl+Scroll,
// Ctrl+Plus/Minus, pinch). Shows a brief popup with the current zoom percent.
let _zoomToastTimer = null;
window.showZoomToast = function(percent) {
    let el = document.getElementById('zoom-toast');
    if (!el) {
        el = document.createElement('div');
        el.id = 'zoom-toast';
        el.style.cssText = 'position:fixed;top:33.33%;left:50%;transform:translateX(-50%);background:var(--bg-panel);color:var(--text-main);border:1px solid var(--border);border-radius:8px;padding:8px 14px;font-size:calc(14px + var(--font-offset));font-weight:600;z-index:999999;box-shadow:0 4px 12px rgba(0,0,0,0.4);pointer-events:none;opacity:0;transition:opacity 0.15s ease;';
        document.body.appendChild(el);
    }
    el.textContent = percent + '%';
    el.style.opacity = '1';
    if (_zoomToastTimer) clearTimeout(_zoomToastTimer);
    _zoomToastTimer = setTimeout(() => { el.style.opacity = '0'; }, 800);
    setTimeout(() => window.dispatchEvent(new Event('resize')), 60);
};

// Core infrastructure
import './bridge.js';
import './config.js';
import './theme.js';
import { flushSession } from './state.js';
import './keybindings.js';
import { loadBindings } from './keybindings.js';

// Player (single source of truth) - must be imported before any UI module
// that subscribes to the player store.
import './src/player/bridge-adapter.ts';

// ── Console → Terminal Bridge ──
// Patches console.log to forward aria-player-tagged messages to Python
// via the QWebChannel debug_log signal. See ./js-console-bridge.js.
import './js-console-bridge.js';
import './src/ui/perf-debug.ts';

// Shared UI
import './library-ui.js';

// All app modules
import './parser.js';
import './db.js';
import './auto-time.js';
import './export.js';
import './import-export.js';
import './tools.js';
import './editing.js';
import './ui.js';
import './src/ui/lrclib-upload.ts';
import './src/ui/updater.ts';
import './init.js';
import './timeline.js';
import './drag.js';
import './word-tap.js';
import './file-loader.js';
import './script.js';
import { initTracks } from './tracks.js';

// Config & Router
import * as config from './config.js';
import { initTheme } from './theme.js';
import { startRouter, getCurrentRoute } from './router.js';

// Player controls (mount as soon as DOM is ready)
import { mountGlobalPlayer, applySavedPrefs } from './src/player/controls/global-bar.ts';
import { mountLibraryMini } from './src/player/controls/library-mini.ts';
import { mountAudiobookPanel } from './src/ui/audiobook-panel.ts';
import { mountCdPlayerPanel } from './src/ui/cd-player-panel.ts';
import { applyScrollbar } from './src/ui/scrollbar.js';
import { initFullscreen } from './src/ui/fullscreen-mode.ts';
import { restorePlaylist, saveNow as saveQueueNow } from './src/player/queue.js';
import { isPageLoaded } from './bridge.js';
import { initOpenFiles } from './src/ui/open-files.ts';
import { initCdAutoplay } from './src/player/cd-autoplay.ts';
import { applyAppFont } from './src/ui/app-font.ts';

 function mountPlayer() {
    mountGlobalPlayer();
    mountLibraryMini();
    mountAudiobookPanel();
    mountCdPlayerPanel();
    import('./src/ui/lyrics-overlay.ts').then(m => m.mountLyricsOverlay());
    import('./src/ui/wake-popup.ts').then(m => m.initWakePopup());
    import('./src/ui/sleep-wake-indicator.ts').then(m => m.initAlarmIndicator());
    import('./src/ui/app-close-warning.ts').then(m => m.initCloseWarning());
 }

function mountScrollbars() {
    // Main-area scrollbars sit below modal overlays (z-index 500) but above
    // the content. Modal scrollbars keep the default high z-index.
    const mainIds = ['library-now-playing', 'library-content', 'timeline-container',
                     'metadata-track-list-body', 'metadata-album-tree'];
    for (const id of mainIds) {
        const el = document.getElementById(id);
        if (el) applyScrollbar(el, null, 0, 'aria-scrollbar-main');
    }
    const tracksWrap = document.querySelector('.tracks-table-wrapper');
    if (tracksWrap) applyScrollbar(tracksWrap, null, 0, 'aria-scrollbar-main');
    const sidebarScroll = document.querySelector('.library-sidebar-scroll');
    if (sidebarScroll) applyScrollbar(sidebarScroll, null, 0, 'aria-scrollbar-main');
    // The settings modal scrolls itself; its bar must stay above its overlay.
    const settingsContent = document.getElementById('settings-modal-content');
    if (settingsContent) applyScrollbar(settingsContent);
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { mountPlayer(); mountScrollbars(); }, { once: true });
} else {
    mountPlayer();
    mountScrollbars();
}

// Ensure config is saved before navigating away
window.addEventListener('beforeunload', () => {
    console.log('[aria-player] beforeunload: saving queue...');
    flushSession();
    saveQueueNow();
    config.save();
});

// Start router immediately
startRouter();

// When bridge becomes ready, run the config-driven init sequence.
// Order matters: load config first (populates the in-memory cache),
// then re-apply anything that reads from config (theme, player prefs).
function onBridgeReady() {
    try {
    config.load();         // populates the in-memory config cache

    // Config is loaded; let any config-driven UI (e.g. the per-word timing
    // toggle) re-sync from the real values. bridge-ready fires before
    // config.load() completes, so listeners that read config must wait for
    // this event instead.
    document.dispatchEvent(new Event('config-loaded'));

    // Poll for QWebEngineView.loadFinished - dispatch page-ready event
    // when the browser GPU/renderer are fully initialized.
    let _pollRetries = 0;
    function pollPageReady() {
        if (isPageLoaded()) {
            window._pageReady = true;
            document.dispatchEvent(new Event('page-ready'));
            return;
        }
        if (++_pollRetries < 100) {
            setTimeout(pollPageReady, 100);
        } else {
            window._pageReady = true;
            document.dispatchEvent(new Event('page-ready'));
        }
    }
    pollPageReady();

    // Apply font settings immediately so they're visible before any UI renders
    const cardScale = config.get('card_size', 2);
    const CARD_WIDTHS = [0, 130, 170, 260];
    const CARD_MAX_WIDTHS = [0, 160, 220, 340];
    const COMPACT_CARD_WIDTHS = [0, 200, 260, 400];
    const COMPACT_CARD_MAX_WIDTHS = [0, 260, 340, 520];
    const v = parseInt(cardScale, 10);
    document.documentElement.style.setProperty('--card-min-w', (CARD_WIDTHS[v] || 160) + 'px');
    document.documentElement.style.setProperty('--card-max-w', (CARD_MAX_WIDTHS[v] || 260) + 'px');
    document.documentElement.style.setProperty('--compact-card-min-w', (COMPACT_CARD_WIDTHS[v] || 250) + 'px');
    document.documentElement.style.setProperty('--compact-card-max-w', (COMPACT_CARD_MAX_WIDTHS[v] || 360) + 'px');
    const fontOffset = config.get('font_offset', 0);
    document.documentElement.style.setProperty('--font-offset', fontOffset + 'px');
    applyAppFont(config.get('app_font', 'techna'));

    restorePlaylist().catch(() => {}).then(() => initOpenFiles());
    initCdAutoplay();
    // loadBindings() runs at module init, but config wasn't populated
    // yet at that point. Re-load bindings now that config is ready so
    // saved keybindings take effect.
    loadBindings();
    // Preload the tracks table in the background so the Tracks section
    // is instant when the user clicks it.
    initTracks();
    applySavedPrefs();     // push saved volume/speed to mpv + store (must be BEFORE initTheme, which
                           // internally calls saveConfig() and would overwrite with stale defaults)
    initTheme();           // re-apply saved theme
    initFullscreen();      // fullscreen mode + F11 + mouse edge detection
    // Deep-link reloads skip the home page, so the home loader never hides.
    // Hide the splash once the bridge/theme are ready for any non-home route.
    const route = getCurrentRoute();
    if (route && route !== '/' && route !== '' && route !== '/home') {
        import('./src/ui/home-ui.js').then(m => m.hideLoadingScreen()).catch(() => {});
    }
    import('./src/ui/onboarding.ts').then(m => m.maybeStartOnboarding()).catch(() => {});
    } catch(e) {
        console.log("[aria-player] onBridgeReady error:", e.message, new Error().stack);
    }
}

if (window.bridge && window.bridgeReady) {
    onBridgeReady();
} else {
    document.addEventListener('bridge-ready', onBridgeReady, { once: true });
}
