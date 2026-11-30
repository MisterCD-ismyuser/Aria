// ── Library UI ──
// Modules are deferred - DOM is ready when this runs.

import * as config from './config.js';
import { closeOnOutsideClick } from './src/ui/modal-helpers.js';
import { renderKeybinds } from './ui.js';

// ── Sidebar Navigation ──

const items = document.querySelectorAll('.library-nav-item');

// If the user clicks a nav link for the section they're already on, scroll
// back to the top of that page instead of re-navigating.
function scrollActivePageToTop(section) {
    const lc = document.getElementById('library-content');
    if (lc && lc.style.display !== 'none') lc.scrollTo({ top: 0, behavior: 'smooth' });
    if (section === 'editor') {
        const tl = document.getElementById('timeline-container');
        if (tl) tl.scrollTo({ top: 0, behavior: 'smooth' });
    }
    // Leave detail sub-views (artist/album/book/reader) back to their grid.
    if (section === 'artists') {
        import('./src/ui/artists-ui.ts').then(m => { if (typeof m.resetArtistsToGrid === 'function') m.resetArtistsToGrid(); });
    } else if (section === 'albums') {
        import('./src/ui/albums-ui.ts').then(m => { if (typeof m.resetAlbumsToGrid === 'function') m.resetAlbumsToGrid(); });
    } else if (section === 'audiobooks') {
        import('./src/ui/audiobooks-ui.ts').then(m => { if (typeof m.resetAudiobooksToGrid === 'function') m.resetAudiobooksToGrid(); });
    } else if (section === 'playlists') {
        import('./src/ui/playlists-ui.ts').then(m => { if (typeof m.resetPlaylistsToGrid === 'function') m.resetPlaylistsToGrid(); });
    }
    focusPageSearch(section);
}

const SEARCH_INPUT_BY_SECTION = {
    tracks: 'library-search',
    favorites: 'fav-search',
    artists: 'artist-search',
    albums: 'album-search',
    audiobooks: 'audiobook-search',
    radio: 'radio-search',
};

// Focus the given section's search box (only if visible), clearing any active
// query first so the page resets to the full list. For pages whose search
// input is built asynchronously (artists/albums/audiobooks/radio), retry
// briefly until it appears. No-op for sections without a mapped input.
export function focusPageSearch(section) {
    const id = SEARCH_INPUT_BY_SECTION[section];
    if (!id) return;
    let tries = 0;
    const attempt = () => {
        const el = document.getElementById(id);
        if (el && el.offsetParent !== null && typeof el.focus === 'function') {
            el.value = '';
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.focus();
            return;
        }
        if (++tries < 40) setTimeout(attempt, 50); // up to ~2s
    };
    attempt();
}

// Already on the target section? (normalizes '' and '/' to home)
function isOnSection(section) {
    let cur = (window.location.hash || '#/').slice(1).split('?')[0];
    if (cur === '' || cur === '/') cur = '/home';
    return ('/' + section) === cur;
}

// Handle nav item clicks - update hash to navigate
items.forEach(item => {
    item.addEventListener('click', () => {
        const section = item.getAttribute('data-section');

        if (section === 'settings') {
            const settingsModal = document.getElementById('settings-modal');
            if (settingsModal) settingsModal.style.display = 'flex';
            document.dispatchEvent(new Event('open-settings'));

            // Open the tab corresponding to the current page
            const activeNav = document.querySelector('.library-nav-item.active');
            if (activeNav) {
                const page = activeNav.dataset.section;
                const tabMap = {
                    home: 'general',
                    favorites: 'library',
                    tracks: 'library',
                    artists: 'library',
                    albums: 'library',
                    audiobooks: 'audiobooks',
                    discs: 'discs',
                    radio: 'general',
                    visualizer: 'general',
                    karaoke: 'general',
                    metadata: 'metadata',
                    editor: 'lyrics-editor',
                };
                const tabName = tabMap[page] || 'general';
                const tab = document.querySelector(`.settings-tab[data-tab="${tabName}"]`);
                if (tab) tab.click();
            }
            return;
        }

        if (isOnSection(section)) {
            scrollActivePageToTop(section);
            return;
        }

        window.location.hash = '/' + section;
    });
});

// Also handle spa-nav-link buttons (home page quick links)
document.querySelectorAll('.spa-nav-link').forEach(link => {
    link.addEventListener('click', () => {
        const section = link.getAttribute('data-section');
        if (!section) return;
        if (isOnSection(section)) {
            scrollActivePageToTop(section);
            return;
        }
        window.location.hash = '/' + section;
    });
});

// ── Resizable Sidebar ──

const SIDEBAR_WIDTH_KEY = 'aria_sidebar_width';
const NOW_PLAYING_WIDTH_KEY = 'aria_now_playing_width';
const MIN_WIDTH = 60;
const MAX_WIDTH = 400;
const DEFAULT_WIDTH = 220;
const NP_DEFAULT_WIDTH = 300;
const COLLAPSE_WIDTH = 130;

function initResizableSidebar() {
    const sidebar = document.querySelector('.library-sidebar');
    if (!sidebar) return;

    // Load saved width - defer if config isn't ready yet
    function applySavedWidth() {
        config.load(); // ensure config is populated (may already be)
        const saved = config.get(SIDEBAR_WIDTH_KEY);
        if (saved) {
            const w = parseInt(saved, 10);
            if (w >= MIN_WIDTH && w <= MAX_WIDTH) {
                sidebar.style.width = w + 'px';
                sidebar.classList.toggle('collapsed', w <= COLLAPSE_WIDTH);
            }
        }
    }
    if (config.isLoaded()) {
        applySavedWidth();
    } else {
        document.addEventListener('bridge-ready', applySavedWidth, { once: true });
    }

    // Add drag handle
    const handle = document.createElement('div');
    handle.className = 'sidebar-resize-handle';
    sidebar.appendChild(handle);

    let isDragging = false;
    let startX = 0;
    let startWidth = 0;

    handle.addEventListener('mousedown', (e) => {
        isDragging = true;
        startX = e.clientX;
        startWidth = sidebar.offsetWidth;
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
        if (!isDragging) return;
        const dx = e.clientX - startX;
        const newWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startWidth + dx));
        sidebar.style.width = newWidth + 'px';
        sidebar.classList.toggle('collapsed', newWidth <= COLLAPSE_WIDTH);
    });

    document.addEventListener('mouseup', () => {
        if (!isDragging) return;
        isDragging = false;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        config.set(SIDEBAR_WIDTH_KEY, sidebar.offsetWidth);
    });
}

initResizableSidebar();

// ── Sidebar collapsed tooltips ──
(function initNavTooltips() {
    const sidebar = document.querySelector('.library-sidebar');
    if (!sidebar) return;

    const tip = document.createElement('div');
    tip.className = 'sidebar-nav-tooltip';
    document.body.appendChild(tip);

    sidebar.addEventListener('mouseover', (e) => {
        if (!sidebar.classList.contains('collapsed')) return;
        const item = e.target.closest('.library-nav-item[data-tooltip]');
        if (!item) return;
        tip.textContent = item.dataset.tooltip;
        tip.classList.add('visible');
        // Position just right of the sidebar, vertically centered on the item
        const r = item.getBoundingClientRect();
        tip.style.left = (r.right + 10) + 'px';
        tip.style.top = (r.top + r.height / 2 - tip.offsetHeight / 2) + 'px';
    });

    sidebar.addEventListener('mouseout', (e) => {
        const item = e.target.closest('.library-nav-item[data-tooltip]');
        if (item) tip.classList.remove('visible');
    });
})();

// ── Settings Modal Handlers ──

// Tab switching
document.querySelectorAll('.settings-tab').forEach(tab => {
    tab.addEventListener('click', () => {
        const tabName = tab.dataset.tab;
        // Update active tab
        document.querySelectorAll('.settings-tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        // Show/hide panels
        document.querySelectorAll('.settings-tab-panel').forEach(p => {
            p.classList.toggle('active', p.dataset.tabPanel === tabName);
        });
        // Render keybinds if switching to that tab
        if (tabName === 'keybinds') {
            renderKeybinds();
        }
    });
});

const settingsClose = document.getElementById('settings-close');
if (settingsClose) {
    settingsClose.addEventListener('click', () => {
        document.getElementById('settings-modal').style.display = 'none';
    });
}

// Click outside to close settings modal
const settingsModal = document.getElementById('settings-modal');
if (settingsModal) {
    closeOnOutsideClick(settingsModal, () => { settingsModal.style.display = 'none'; });
}

// Theme swatch clicks
document.querySelectorAll('.theme-swatch').forEach(el => {
    el.addEventListener('click', () => {
        const theme = el.dataset.theme;
        if (theme) {
            import('./theme.js').then(m => m.applyTheme(theme));
        }
    });
});

// Reset keybinds button
const resetKeybindsBtn = document.getElementById('settings-reset-keybinds');
if (resetKeybindsBtn) {
    resetKeybindsBtn.addEventListener('click', () => {
        import('./keybindings.js').then(m => {
            m.resetBindings();
            renderKeybinds();
        });
    });
}

// Reset confirm dialog handlers
const resetConfirmClose = document.getElementById('reset-confirm-close');
const resetConfirmCancel = document.getElementById('reset-confirm-cancel');
if (resetConfirmClose) resetConfirmClose.addEventListener('click', () => {
    document.getElementById('reset-confirm-modal').style.display = 'none';
});
if (resetConfirmCancel) resetConfirmCancel.addEventListener('click', () => {
    document.getElementById('reset-confirm-modal').style.display = 'none';
});

const resetConfirmOk = document.getElementById('reset-confirm-ok');
if (resetConfirmOk) resetConfirmOk.addEventListener('click', () => {
    config.set('aria_auto_time_model', '');
    config.set('aria_auto_time_lang', '');
    config.set('demucs_model', '');
    config.set('installed_variant', '');
    document.getElementById('reset-confirm-modal').style.display = 'none';
    document.getElementById('settings-modal').style.display = 'none';
});


// ── Resizable Now-Playing Panel ──

function initResizableNowPlaying() {
    const panel = document.querySelector('.now-playing-panel');
    if (!panel) return;

    // Load saved width - defer if config isn't ready yet
    function applySavedWidth() {
        config.load(); // ensure config is populated (may already be)
        const saved = config.get(NOW_PLAYING_WIDTH_KEY);
        if (saved) {
            const w = parseInt(saved, 10);
            if (w >= MIN_WIDTH && w <= MAX_WIDTH) {
                panel.style.width = w + 'px';
            }
        }
    }
    if (config.isLoaded()) {
        applySavedWidth();
    } else {
        document.addEventListener('bridge-ready', applySavedWidth, { once: true });
    }

    const handle = panel.querySelector('.sidebar-resize-left');
    if (!handle) return;

    let isDragging = false;
    let startX = 0;
    let startWidth = 0;

    handle.addEventListener('mousedown', (e) => {
        isDragging = true;
        startX = e.clientX;
        startWidth = panel.offsetWidth;
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
        if (!isDragging) return;
        const dx = startX - e.clientX;
        const newWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startWidth + dx));
        panel.style.width = newWidth + 'px';
    });

    document.addEventListener('mouseup', () => {
        if (!isDragging) return;
        isDragging = false;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        config.set(NOW_PLAYING_WIDTH_KEY, panel.offsetWidth);
    });
}

initResizableNowPlaying();
