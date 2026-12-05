import * as config from '../../config.js';
import './onboarding.css';
import { ONBOARDING_ENABLED } from './onboarding-flags.ts';
import { addToQueueAction } from '../player/queue-actions.ts';
import * as bridge from '../../bridge.js';
import { localUrlVersioned } from './shared.js';

let _shown = false;
let _waiting = false;
let _scheduled = false;
let _timers: number[] = [];
let _dismissTimer: number | null = null;
let _onRoute: (() => void) | null = null;

function isDemo(): boolean {
    const w = window as any;
    return !!(w.__ARIA_DEMO_ACTIVE__ || w.__ARIA_DEMO_AUDIO__);
}

function isHome(): boolean {
    const hash = window.location.hash || '';
    return hash === '' || hash === '#/' || hash === '#/home';
}

function schedule(fn: () => void, ms: number): void {
    _timers.push(window.setTimeout(fn, ms));
}

export function maybeShowHomeTip(): void {
    if (isDemo()) return;
    if (!ONBOARDING_ENABLED) return;
    if (config.get('onboarding_tip_done', true)) return;
    if (_shown || _scheduled) return;
    if (!isHome()) {
        if (_waiting) return;
        _waiting = true;
        window.addEventListener('hashchange', onHash, { once: true });
        return;
    }
    _scheduled = true;
    showWhenReady(0);
}

function onHash(): void {
    _waiting = false;
    if (isHome()) maybeShowHomeTip();
}

function showWhenReady(attempt: number): void {
    if (_shown) return;
    if (!isHome()) {
        _scheduled = false;
        return;
    }
    const home = document.getElementById('section-home');
    const visible = home && getComputedStyle(home).display !== 'none';
    if (!visible && attempt < 20) {
        schedule(() => showWhenReady(attempt + 1), 100);
        return;
    }
    _scheduled = false;
    showTip();
}

function showTip(): void {
    if (_shown || isDemo()) return;
    _shown = true;
    config.set('onboarding_tip_done', true);
    config.save();

    const home = document.getElementById('section-home');
    const target = document.getElementById('library-now-playing') || document.getElementById('now-playing-panel');
    const targetRect = target ? target.getBoundingClientRect() : null;

    let card: HTMLElement | null = null;
    const isVisible = (el: HTMLElement): boolean => {
        const rect = el.getBoundingClientRect();
        return rect.bottom > 8 && rect.top < window.innerHeight - 8
            && rect.right > 8 && rect.left < window.innerWidth - 8 && rect.width > 0;
    };
    const pickVisibleFrom = (root: HTMLElement | null): HTMLElement | null => {
        if (!root) return null;
        return Array.from(root.querySelectorAll<HTMLElement>('div[draggable]')).find(isVisible) || null;
    };
    if (home) {
        const preferredRows = ['most_played-row', 'explore-row', 'recently_played-row', 'favorite_songs-row'];
        for (const rowId of preferredRows) {
            const picked = pickVisibleFrom(document.getElementById(rowId));
            if (picked) { card = picked; break; }
        }
        if (!card) {
            for (const rowId of preferredRows) {
                const row = document.getElementById(rowId);
                const section = row?.closest<HTMLElement>('[data-section-id]');
                if (!row || !section || getComputedStyle(section).display === 'none') continue;
                const picked = row.querySelector<HTMLElement>('div[draggable]');
                if (picked) { card = picked; break; }
            }
        }
        if (!card) {
            const all = Array.from(home.querySelectorAll<HTMLElement>('div[draggable]'));
            card = all.find(isVisible) || all[0] || null;
        }
        if (card) {
            const rect = card.getBoundingClientRect();
            if (rect.top < 80 || rect.bottom > window.innerHeight - 80) {
                card.scrollIntoView({ block: 'center', inline: 'nearest' });
            }
        }
    }
    const cardRect = card ? card.getBoundingClientRect() : null;
    let song = card ? (card as any).__ariaSong : null;
    if (!song) {
        try {
            const raw = bridge.getLibrary();
            if (raw && typeof raw.then !== 'function') {
                const songs = JSON.parse(raw || '[]');
                song = songs.find((candidate: any) => candidate && candidate.file_path) || null;
            }
        } catch (_) {}
    }

    const overlay = document.createElement('div');
    overlay.className = 'aria-tip';
    overlay.innerHTML = `
        <div class="aria-tip-popup" role="status">
            <div class="aria-tip-step">Step 3 of 3</div>
            <p class="aria-tip-text">Start playing your music by dragging a card into the queue. Or choose one of the hover actions. Have fun exploring all Aria has to offer!</p>
            <p class="aria-tip-status" id="aria-tip-status"></p>
            <button type="button" class="btn btn-primary" id="aria-tip-dismiss">Got it</button>
        </div>`;
    const popup = overlay.querySelector<HTMLElement>('.aria-tip-popup')!;
    const statusEl = overlay.querySelector<HTMLElement>('#aria-tip-status')!;
    const dismissButton = overlay.querySelector<HTMLButtonElement>('#aria-tip-dismiss');

    const sourceLeft = cardRect ? cardRect.left : window.innerWidth * 0.38 - 100;
    const sourceTop = cardRect ? cardRect.top : window.innerHeight * 0.28;
    const sourceWidth = cardRect ? cardRect.width : 200;
    const sourceHeight = cardRect ? cardRect.height : 250;
    const sourceCenterX = sourceLeft + sourceWidth / 2;
    const sourceCenterY = sourceTop + sourceHeight / 2;
    const targetCenterX = targetRect ? targetRect.left + targetRect.width / 2 : window.innerWidth - 180;
    const targetCenterY = targetRect ? targetRect.top + targetRect.height / 2 : window.innerHeight * 0.5;
    const startX = window.innerWidth * 0.46;
    const startY = window.innerHeight * 0.52;

    let previousOverlayDisplay: string | null = null;
    let cardOverlay: HTMLElement | null = null;
    if (card) {
        cardOverlay = card.querySelector<HTMLElement>('.mp-card-overlay, .rp-card-overlay, .ex-card-overlay');
        if (cardOverlay) previousOverlayDisplay = cardOverlay.style.display;
    }

    let ghost: HTMLElement | null = null;
    let added = false;

    const restoreCard = () => {
        if (cardOverlay) cardOverlay.style.display = previousOverlayDisplay ?? 'none';
        if (target) target.classList.remove('aria-tip-target');
    };

    const dismiss = () => {
        _timers.forEach(timer => window.clearTimeout(timer));
        _timers = [];
        if (_dismissTimer !== null) {
            window.clearTimeout(_dismissTimer);
            _dismissTimer = null;
        }
        restoreCard();
        if (_onRoute) {
            window.removeEventListener('hashchange', _onRoute);
            _onRoute = null;
        }
        overlay.remove();
        _shown = true;
    };

    const addSong = () => {
        if (added || !song || !song.file_path) return;
        added = true;
        addToQueueAction([song]);
        statusEl.textContent = 'Added to your queue.';
        statusEl.classList.add('visible');
    };

    const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
        popup.classList.add('visible');
        if (target) target.classList.add('aria-tip-target');
        addSong();
        overlay.appendChild(popup);
        document.body.appendChild(overlay);
        _dismissTimer = window.setTimeout(dismiss, 20000);
        dismissButton?.addEventListener('click', dismiss);
        _onRoute = () => { if (!isHome()) dismiss(); };
        window.addEventListener('hashchange', _onRoute);
        return;
    }

    const spotlight = document.createElement('div');
    spotlight.className = 'aria-tip-spotlight';
    spotlight.style.left = `${startX + 15}px`;
    spotlight.style.top = `${startY + 19}px`;

    const cursor = document.createElement('div');
    cursor.className = 'aria-tip-cursor';
    cursor.style.left = `${startX}px`;
    cursor.style.top = `${startY}px`;
    cursor.innerHTML = '<svg viewBox="0 0 24 28" xmlns="http://www.w3.org/2000/svg"><path d="M3.5 2.5 L3.5 22 L9.8 16.2 L13.6 25.5 L17.2 23.9 L13.3 14.7 L21 14.1 Z" fill="#ffffff" stroke="#101114" stroke-width="1.4" stroke-linejoin="round"/></svg>';

    const createGhost = () => {
        ghost = document.createElement('div');
        ghost.className = 'aria-tip-ghost';
        ghost.style.left = `${sourceLeft}px`;
        ghost.style.top = `${sourceTop}px`;
        ghost.style.width = `${sourceWidth}px`;
        ghost.style.height = `${sourceHeight}px`;
        if (card) {
            const clone = card.cloneNode(true) as HTMLElement;
            clone.style.width = '100%';
            clone.style.height = '100%';
            clone.style.flex = 'none';
            clone.style.margin = '0';
            clone.style.setProperty('content-visibility', 'visible');
            clone.querySelectorAll<HTMLElement>('.mp-card-overlay, .rp-card-overlay, .ex-card-overlay').forEach(el => { el.style.display = 'none'; });
            ghost.appendChild(clone);
        } else {
            const art = document.createElement('div');
            art.className = 'aria-tip-ghost-art';
            art.style.height = 'calc(100% - 52px)';
            const coverPath = song && song.cover_art_path && song.cover_art_path !== 'not-found'
                ? localUrlVersioned(song.cover_art_path, song.cover_art_version)
                : '';
            if (coverPath) {
                const image = document.createElement('img');
                image.src = coverPath;
                image.alt = '';
                image.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block;';
                art.appendChild(image);
            } else {
                art.innerHTML = '<i class="fas fa-music"></i>';
            }
            const meta = document.createElement('div');
            meta.style.cssText = 'padding:8px 10px;overflow:hidden;';
            const title = document.createElement('div');
            title.style.cssText = 'font-size:calc(12px + var(--font-offset));color:var(--text-main);font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
            title.textContent = (song && song.title) || 'Your music';
            const artist = document.createElement('div');
            artist.style.cssText = 'font-size:calc(10px + var(--font-offset));color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
            artist.textContent = (song && song.artist) || '';
            meta.appendChild(title);
            meta.appendChild(artist);
            ghost.appendChild(art);
            ghost.appendChild(meta);
        }
        overlay.appendChild(ghost);
    };

    overlay.appendChild(spotlight);
    overlay.appendChild(cursor);
    overlay.appendChild(popup);
    document.body.appendChild(overlay);
    popup.classList.add('visible');

    dismissButton?.addEventListener('click', dismiss);
    _onRoute = () => { if (!isHome()) dismiss(); };
    window.addEventListener('hashchange', _onRoute);
    _dismissTimer = window.setTimeout(dismiss, 20000);

    schedule(() => spotlight.classList.add('fading'), 2200);
    schedule(() => {
        spotlight.remove();
        cursor.style.left = `${sourceCenterX}px`;
        cursor.style.top = `${sourceCenterY}px`;
    }, 2650);
    schedule(() => {
        if (cardOverlay) cardOverlay.style.display = 'flex';
        if (!card && !ghost) createGhost();
        cursor.classList.add('click');
        const click = document.createElement('div');
        click.className = 'aria-tip-click';
        click.style.left = `${sourceCenterX}px`;
        click.style.top = `${sourceCenterY}px`;
        overlay.appendChild(click);
        schedule(() => click.remove(), 700);
    }, 4450);
    schedule(() => {
        if (cardOverlay) cardOverlay.style.display = previousOverlayDisplay ?? 'none';
        if (!ghost) createGhost();
        if (!ghost) return;
        cursor.style.transitionDuration = '2s';
        if (target) target.classList.add('aria-tip-target');
        requestAnimationFrame(() => {
            if (!ghost) return;
            ghost.style.left = `${targetCenterX - sourceWidth / 2}px`;
            ghost.style.top = `${targetCenterY - sourceHeight / 2}px`;
            cursor.style.left = `${targetCenterX}px`;
            cursor.style.top = `${targetCenterY}px`;
        });
    }, 5600);
    schedule(() => {
        if (ghost) {
            ghost.style.opacity = '0';
            const dyingGhost = ghost;
            setTimeout(() => dyingGhost.remove(), 300);
        }
        restoreCard();
        addSong();
    }, 7700);
}
