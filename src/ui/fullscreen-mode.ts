// ── Fullscreen / Immersive Mode ──
//
// Hides sidebar, right panel, and player bar. Panels slide in from edges
// when the mouse approaches them. A fullscreen toggle button appears on
// mouse movement and hides when in fullscreen mode.

import * as bridge from '../../bridge.js';
import * as config from '../../config.js';

let _isFullscreen = false;
let _hideBtnTimeout: ReturnType<typeof setTimeout> | null = null;

const _fullscreenChangeCallbacks: (() => void)[] = [];

export function onFullscreenChange(cb: () => void): void {
    _fullscreenChangeCallbacks.push(cb);
}

const EDGE_PX = 30;       // how close to edge (px) to reveal a panel
const ANIM_LOCK_MS = 350;  // block panel close during slide animation

function latchSidebar(): number { return (config.get('aria_sidebar_width', 220) as number) + 30; }
function latchRight(): number { return (config.get('aria_now_playing_width', 300) as number) + 50; }
const LATCH_PLAYER = 80; // player bar is fixed height

// Per-panel lock timers - prevent closing during animation
let _sideLockedUntil = 0;
let _rightLockedUntil = 0;
let _playLockedUntil = 0;

export function initFullscreen(): void {
    // F11 keyboard shortcut
    document.addEventListener('keydown', (e) => {
        if (e.key === 'F11') {
            e.preventDefault();
            toggleFullscreen();
        }
    });

    // Click handler for fullscreen button
    const btn = document.getElementById('fullscreen-btn');
    if (btn) {
        btn.addEventListener('click', () => toggleFullscreen());
    }

    // Mouse move - panel reveal + button visibility
    document.addEventListener('mousemove', onMouseMove);

    // Mouse leaves window - hide all panels
    document.addEventListener('mouseleave', () => {
        if (!_isFullscreen) return;
        document.querySelectorAll<HTMLElement>('.active-panel').forEach(el => {
            el.classList.remove('active-panel');
        });
    });
}

function onMouseMove(e: MouseMove): void {
    showFullscreenButton();

    if (!_isFullscreen) return;

    const { clientX, clientY } = e;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const now = Date.now();

    const sidebar = document.querySelector<HTMLElement>('.library-sidebar');
    const rightPanel = document.querySelector<HTMLElement>('.now-playing-panel');
    const playerBar = document.querySelector<HTMLElement>('.player-controls');

    const sidebarActive = sidebar?.classList.contains('active-panel') ?? false;
    const rightPanelActive = rightPanel?.classList.contains('active-panel') ?? false;
    const playerBarActive = playerBar?.classList.contains('active-panel') ?? false;

    // Edge-zone triggers (sidebar has 100px deadspace at bottom)
    const edgeSidebar = clientX < EDGE_PX && clientY < h - 100;
    const edgeRightPanel = clientX > w - EDGE_PX && clientY > 100;
    const edgePlayerBar = clientY > h - EDGE_PX;

    // Renew lock when mouse is in the edge zone
    if (edgeSidebar) _sideLockedUntil = now + ANIM_LOCK_MS;
    if (edgeRightPanel) _rightLockedUntil = now + ANIM_LOCK_MS;
    if (edgePlayerBar) _playLockedUntil = now + ANIM_LOCK_MS;

    // Determine active state for each panel
    const sidebarActiveNow = edgeSidebar
        || now < _sideLockedUntil
        || (sidebarActive && clientX < latchSidebar() && clientY < h - 100);
    const rightPanelActiveNow = edgeRightPanel
        || now < _rightLockedUntil
        || (rightPanelActive && clientX > w - latchRight());
    const playerBarActiveNow = edgePlayerBar
        || now < _playLockedUntil
        || (playerBarActive && clientY > h - LATCH_PLAYER);

    // Determine trigger reason for each panel
    const sideTrigger = edgeSidebar ? 'edge' : (now < _sideLockedUntil ? 'lock' : 'latch');
    const rightTrigger = edgeRightPanel ? 'edge' : (now < _rightLockedUntil ? 'lock' : 'latch');
    const playTrigger = edgePlayerBar ? 'edge' : (now < _playLockedUntil ? 'lock' : 'latch');

    setPanelActive(sidebar, sidebarActiveNow);
    setPanelActive(rightPanel, rightPanelActiveNow);
    setPanelActive(playerBar, playerBarActiveNow);
}

function setPanelActive(panel: HTMLElement | null, active: boolean): void {
    if (!panel) return;
    panel.classList.toggle('active-panel', active);
}

function showFullscreenButton(): void {
    const btn = document.getElementById('fullscreen-btn');
    const wrap = document.getElementById('fullscreen-btn-wrap');
    if (!btn) return;
    btn.style.opacity = '1';
    if (wrap) wrap.style.opacity = '1';
    if (_hideBtnTimeout) clearTimeout(_hideBtnTimeout);
    _hideBtnTimeout = setTimeout(() => {
        btn.style.opacity = '0';
        if (wrap) wrap.style.opacity = '0';
    }, 2500);
}

export function toggleFullscreen(): void {
    _isFullscreen = !_isFullscreen;
    document.body.classList.toggle('fullscreen-mode', _isFullscreen);
    bridge.toggleFullscreen();

    const btn = document.getElementById('fullscreen-btn');
    const icon = btn?.querySelector('i');
    if (icon) icon.className = _isFullscreen ? 'fas fa-compress' : 'fas fa-expand';

    if (!_isFullscreen) {
        document.querySelectorAll<HTMLElement>('.active-panel').forEach(el => {
            el.classList.remove('active-panel');
            if (el._hideTimer) { clearTimeout(el._hideTimer); el._hideTimer = undefined; }
        });
    }
    showFullscreenButton();

    // Notify subscribers (e.g., mini visualizer needs to resize)
    requestAnimationFrame(() => {
        _fullscreenChangeCallbacks.forEach(cb => cb());
    });
}

// Extend HTMLElement to allow storing hide timers
declare global {
    interface HTMLElement {
        _hideTimer?: ReturnType<typeof setTimeout>;
    }
}
