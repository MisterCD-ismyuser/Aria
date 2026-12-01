// ── Playlist card color picker ──
// Small HTML modal for choosing a playlist's fallback card/banner color.
// Custom colors are typed as hex so no native color dialog is used.

import * as bridge from '../../bridge.js';
import { THEMES } from '../../theme.js';
import { closeOnOutsideClick } from './modal-helpers.js';

// One swatch per built-in theme, using that theme's muted color so the
// picker stays in sync with the app's palettes.
export const PLAYLIST_SWATCHES = Object.values(THEMES).map((theme: any) => ({
    label: theme.label,
    color: theme.vars['--text-muted'],
}));
export const PLAYLIST_PALETTE = PLAYLIST_SWATCHES.map((swatch) => swatch.color);

export function randomPlaylistColor(): string {
    return PLAYLIST_PALETTE[Math.floor(Math.random() * PLAYLIST_PALETTE.length)];
}

function normalizeHex(raw: string): string | null {
    let value = String(raw || '').trim().replace(/^#/, '');
    if (/^[0-9a-f]{3}$/i.test(value)) {
        value = value.split('').map((c) => c + c).join('');
    }
    return /^[0-9a-f]{6}$/i.test(value) ? '#' + value.toLowerCase() : null;
}

async function applyColor(playlistId: number, color: string): Promise<void> {
    try {
        await bridge.setPlaylistColor(playlistId, color);
    } catch (_) {}
    document.dispatchEvent(new Event('playlists-changed'));
}

export function openPlaylistColorModal(playlistId: number, currentColor: string): void {
    const current = normalizeHex(currentColor) || '';
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.style.display = 'flex';
    overlay.innerHTML = `
        <div class="modal-box playlist-color-modal" role="dialog" aria-modal="true">
            <div class="modal-header">
                <h3 style="margin:0;"><i class="fas fa-palette" style="color:var(--accent); margin-right:8px;"></i> Playlist Color</h3>
                <button class="icon-btn" data-close title="Close"><i class="fas fa-times"></i></button>
            </div>
            <div class="playlist-color-body">
                <div class="playlist-color-note">Used behind the card when the playlist has no cover image.</div>
                <div class="playlist-color-label">Preset colors</div>
                <div class="playlist-color-swatches" data-swatches></div>
                <div class="playlist-color-label" style="margin-top:18px;">Custom color</div>
                <div class="playlist-color-custom-row">
                    <span class="playlist-color-preview" data-preview></span>
                    <input class="playlist-color-hex" data-hex type="text" maxlength="7" placeholder="#RRGGBB" spellcheck="false">
                    <button class="btn btn-primary" data-apply>Apply</button>
                </div>
            </div>
            <div class="playlist-color-footer">
                <button class="btn" data-cancel>Cancel</button>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);

    const swatches = overlay.querySelector<HTMLElement>('[data-swatches]')!;
    const preview = overlay.querySelector<HTMLElement>('[data-preview]')!;
    const hexInput = overlay.querySelector<HTMLInputElement>('[data-hex]')!;
    const applyBtn = overlay.querySelector<HTMLButtonElement>('[data-apply]')!;

    let closed = false;
    function onKeyDown(e: KeyboardEvent): void {
        if (e.key === 'Escape') close();
    }
    const close = (): void => {
        if (closed) return;
        closed = true;
        document.removeEventListener('keydown', onKeyDown);
        overlay.remove();
    };

    const commit = (color: string): void => {
        close();
        void applyColor(playlistId, color);
    };

    const updatePreview = (): void => {
        const value = normalizeHex(hexInput.value);
        preview.style.background = value || 'var(--bg-dark)';
        hexInput.classList.toggle('invalid', !!hexInput.value.trim() && !value);
    };

    for (const { label, color } of PLAYLIST_SWATCHES) {
        const swatch = document.createElement('button');
        swatch.type = 'button';
        swatch.className = 'playlist-color-swatch';
        swatch.dataset.color = color;
        swatch.style.background = color;
        swatch.title = `${label} · ${color}`;
        if (color === current) swatch.classList.add('selected');
        swatch.addEventListener('click', () => commit(color));
        swatches.appendChild(swatch);
    }

    const applyCustom = (): void => {
        const value = normalizeHex(hexInput.value);
        if (!value) {
            hexInput.classList.add('invalid');
            hexInput.focus();
            return;
        }
        commit(value);
    };

    hexInput.value = current;
    updatePreview();
    hexInput.addEventListener('input', updatePreview);
    hexInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') applyCustom();
    });
    applyBtn.addEventListener('click', applyCustom);

    overlay.querySelector('[data-close]')?.addEventListener('click', close);
    overlay.querySelector('[data-cancel]')?.addEventListener('click', close);
    closeOnOutsideClick(overlay, close);

    document.addEventListener('keydown', onKeyDown);

    requestAnimationFrame(() => hexInput.focus());
}
