import * as config from '../../config.js';
import * as bridge from '../../bridge.js';
import { THEMES, applyThemeImmediate } from '../../theme.js';
import { applyQuickCustomTheme, currentThemeColors } from './quick-theme.ts';
import { applyScrollbar } from './scrollbar.js';
import { closeOnOutsideClick } from './modal-helpers.js';
import { askImportOptions, importMusicFolderPath } from './library-manager.js';
import { hideLoadingScreen } from './home-ui.js';
import { maybeShowHomeTip } from './onboarding-tip.ts';
import { ONBOARDING_ENABLED, ONBOARDING_VERSION } from './onboarding-flags.ts';
import './onboarding.css';

let _overlay: HTMLElement | null = null;

function isDemo(): boolean {
    const w = window as any;
    return !!(w.__ARIA_DEMO_ACTIVE__ || w.__ARIA_DEMO_AUDIO__);
}

function isHome(): boolean {
    const hash = window.location.hash || '';
    return hash === '' || hash === '#/' || hash === '#/home';
}

function forceOnboarding(): boolean {
    try {
        return new URLSearchParams(window.location.search).has('onboarding');
    } catch (_) {
        return false;
    }
}

export async function maybeStartOnboarding(): Promise<void> {
    if (isDemo()) return;
    const forced = forceOnboarding();
    if (!ONBOARDING_ENABLED && !forced) return;
    if (!forced && Number(config.get('onboarding_version', 0)) >= ONBOARDING_VERSION) {
        maybeShowHomeTip();
        return;
    }
    buildOnboarding();
}

function buildOnboarding(): void {
    if (_overlay) return;
    const overlay = document.createElement('div');
    overlay.className = 'aria-onboarding';
    overlay.innerHTML = `
        <div class="aria-onboarding-card" role="dialog" aria-modal="true" aria-labelledby="aria-onboarding-title">
            <div class="aria-onboarding-head">
                <span class="aria-onboarding-step" id="aria-onboarding-step-label">Step 1 of 3</span>
                <button type="button" class="aria-onboarding-skip" id="aria-onboarding-skip">Skip setup</button>
            </div>
            <div class="aria-onboarding-progress"><span id="aria-onboarding-progress-fill" style="width:33%"></span></div>

            <div class="aria-onboarding-step-panel active" data-step="1">
                <h2 class="aria-onboarding-title" id="aria-onboarding-title">Welcome to Aria</h2>
                <p class="aria-onboarding-sub">Pick a theme. You can change it later in Settings.</p>
                <div class="theme-grid aria-onboarding-theme-grid" id="aria-onboarding-themes"></div>
                <div class="aria-onboarding-quick">
                    <div class="custom-theme-row">
                        <span class="custom-theme-label">Background</span>
                        <input type="color" id="onboarding-theme-bg">
                    </div>
                    <div class="custom-theme-row">
                        <span class="custom-theme-label">Accent</span>
                        <input type="color" id="onboarding-theme-accent">
                    </div>
                    <p class="aria-onboarding-note">Aria picks the rest. Fine-tune every color later in Settings.</p>
                </div>
                <div class="aria-onboarding-actions">
                    <button type="button" class="btn btn-primary" id="aria-onboarding-next">Continue</button>
                </div>
            </div>

            <div class="aria-onboarding-step-panel" data-step="2">
                <h2 class="aria-onboarding-title">Where's your music?</h2>
                <p class="aria-onboarding-sub">Choose a folder. Aria scans it locally and never uploads anything.</p>
                <div class="aria-onboarding-folder-box">
                    <button type="button" class="aria-onboarding-choose" id="aria-onboarding-choose"><i class="fas fa-folder-open"></i><span>Choose folder</span></button>
                    <p class="aria-onboarding-folder-path" id="aria-onboarding-folder-path" style="display:none"></p>
                    <p class="aria-onboarding-folder-status" id="aria-onboarding-folder-status"></p>
                </div>
                <div class="aria-onboarding-actions">
                    <button type="button" class="aria-onboarding-secondary" id="aria-onboarding-later" title="Continue without adding music">Not now</button>
                </div>
            </div>
        </div>`;
    document.body.appendChild(overlay);
    _overlay = overlay;

    const card = overlay.querySelector<HTMLElement>('.aria-onboarding-card');
    if (card) applyScrollbar(card, overlay);

    const stepLabel = overlay.querySelector<HTMLElement>('#aria-onboarding-step-label');
    const progress = overlay.querySelector<HTMLElement>('#aria-onboarding-progress-fill');
    const stepPanels = Array.from(overlay.querySelectorAll<HTMLElement>('.aria-onboarding-step-panel'));

    const showStep = (step: number) => {
        stepPanels.forEach(panel => panel.classList.toggle('active', panel.dataset.step === String(step)));
        if (stepLabel) stepLabel.textContent = `Step ${step} of 3`;
        if (progress) progress.style.width = step === 1 ? '33%' : '66%';
        const scroller = overlay.querySelector<HTMLElement>('.aria-onboarding-card');
        if (scroller) scroller.scrollTop = 0;
    };

    let finished = false;
    const finish = (withTip: boolean) => {
        if (finished) return;
        finished = true;
        config.set('onboarding_version', ONBOARDING_VERSION);
        config.set('onboarding_complete', true);
        config.set('onboarding_tip_done', !withTip);
        config.save();
        overlay.remove();
        _overlay = null;
        if (!isHome()) window.location.hash = '/';
        if (withTip) maybeShowHomeTip();
    };

    overlay.querySelector<HTMLElement>('#aria-onboarding-skip')?.addEventListener('click', () => finish(false));
    overlay.querySelector<HTMLElement>('#aria-onboarding-next')?.addEventListener('click', () => showStep(2));
    overlay.querySelector<HTMLElement>('#aria-onboarding-later')?.addEventListener('click', () => finish(true));
    closeOnOutsideClick(overlay, () => finish(false));

    const grid = overlay.querySelector<HTMLElement>('#aria-onboarding-themes');
    const quickBg = overlay.querySelector<HTMLInputElement>('#onboarding-theme-bg');
    const quickAccent = overlay.querySelector<HTMLInputElement>('#onboarding-theme-accent');

    const syncQuick = () => {
        const colors = currentThemeColors();
        if (quickBg) quickBg.value = colors.background;
        if (quickAccent) quickAccent.value = colors.accent;
    };

    if (grid) {
        const current = config.get('aria_theme', 'aria');
        Object.entries(THEMES as Record<string, any>).forEach(([key, theme]) => {
            const swatch = document.createElement('div');
            swatch.className = 'theme-swatch';
            swatch.dataset.theme = key;
            swatch.tabIndex = 0;
            swatch.setAttribute('role', 'button');
            swatch.setAttribute('aria-label', `${theme.label || key} theme`);
            swatch.innerHTML = `
                <div class="theme-swatch-colors">
                    <div class="theme-swatch-dot" style="background:${theme.vars['--bg-dark'] || '#050e15'};"></div>
                    <div class="theme-swatch-dot" style="background:${theme.vars['--bg-panel'] || '#091926'};"></div>
                    <div class="theme-swatch-dot" style="background:${theme.vars['--accent'] || '#66b3ff'};"></div>
                </div>
                <div class="theme-swatch-label">${theme.label || key}</div>`;
            if (current === key) swatch.classList.add('active');
            const select = () => {
                applyThemeImmediate(key);
                grid?.querySelectorAll('.theme-swatch').forEach(el => el.classList.toggle('active', (el as HTMLElement).dataset.theme === key));
                syncQuick();
            };
            swatch.addEventListener('click', select);
            swatch.addEventListener('keydown', event => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    select();
                }
            });
            grid.appendChild(swatch);
        });
        syncQuick();
    }

    const applyQuick = () => {
        if (!quickBg || !quickAccent) return;
        applyQuickCustomTheme(quickBg.value, quickAccent.value);
        grid?.querySelectorAll('.theme-swatch').forEach(el => el.classList.remove('active'));
    };
    quickBg?.addEventListener('input', applyQuick);
    quickAccent?.addEventListener('input', applyQuick);

    const choose = overlay.querySelector<HTMLButtonElement>('#aria-onboarding-choose');
    const pathEl = overlay.querySelector<HTMLElement>('#aria-onboarding-folder-path');
    const statusEl = overlay.querySelector<HTMLElement>('#aria-onboarding-folder-status');
    choose?.addEventListener('click', async () => {
        choose.disabled = true;
        const label = choose.querySelector('span');
        if (label) label.textContent = 'Choosing folder...';
        try {
            const path = await bridge.pickFolder();
            if (!path) {
                choose.disabled = false;
                if (label) label.textContent = 'Choose folder';
                return;
            }
            if (pathEl) {
                pathEl.textContent = path;
                pathEl.title = path;
                pathEl.style.display = '';
            }
            if (statusEl) statusEl.textContent = 'Preparing import...';
            const choice = await askImportOptions(path);
            importMusicFolderPath(path, choice.scope || 'none');
            finish(true);
        } catch (_) {
            choose.disabled = false;
            if (label) label.textContent = 'Choose folder';
            if (statusEl) statusEl.textContent = '';
        }
    });

    hideLoadingScreen();
}
