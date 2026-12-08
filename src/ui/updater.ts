import * as bridge from '../../bridge.js';
import * as config from '../../config.js';
import { applyScrollbar } from './scrollbar.js';
import { closeOnOutsideClick } from './modal-helpers.js';
import { escHtml } from './shared.js';

interface UpdateInfo {
    ok: boolean;
    current?: string;
    latest?: string;
    tag?: string;
    updateAvailable?: boolean;
    canInstall?: boolean;
    installReason?: string;
    appimagePath?: string;
    size?: number;
    notes?: string;
    releaseUrl?: string;
    releasedAt?: string;
    error?: string;
}

interface InstallResult {
    ok: boolean;
    installed?: boolean;
    cancelled?: boolean;
    path?: string;
    version?: string;
    notes?: string;
    releaseUrl?: string;
    size?: number;
    error?: string;
}

interface NotesResult {
    ok: boolean;
    version?: string;
    notes?: string;
    releaseUrl?: string;
    error?: string;
}

interface ModalButton {
    label: string;
    primary?: boolean;
    onClick: () => void;
}

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

let overlay: HTMLElement | null = null;
let modalBox: HTMLElement | null = null;
let bodyEl: HTMLElement | null = null;
let titleEl: HTMLElement | null = null;
let footerEl: HTMLElement | null = null;
let scrollbarsReady = false;
let currentVersion = '';
let initDone = false;
let busy = false;
let checkInFlight: Promise<void> | null = null;
let installJobId = '';
let closeHandler: (() => void) | null = null;
let pendingUpdate: UpdateInfo | null = null;
let manualCheckQueued = false;

function parseJson<T>(raw: string, fallback: T): T {
    try {
        return JSON.parse(raw || '') as T;
    } catch (_) {
        return fallback;
    }
}

function bridgeAvailable(): boolean {
    const w = window as any;
    return !!w.bridge && !!w.bridgeReady && !!w.bridge.check_for_updates;
}

function isDemo(): boolean {
    const w = window as any;
    return !!(w.__ARIA_DEMO_ACTIVE__ || w.__ARIA_DEMO_AUDIO__);
}

function formatBytes(value: number): string {
    if (!Number.isFinite(value) || value <= 0) return '';
    const mb = value / (1024 * 1024);
    return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

function inlineNotes(text: string): string {
    return escHtml(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

function renderNotes(notes: string): string {
    const lines = String(notes || '').replace(/\r\n/g, '\n').split('\n');
    const out: string[] = [];
    for (const raw of lines) {
        const line = raw.trim();
        if (!line) {
            out.push('<div style="height:8px;"></div>');
            continue;
        }
        const heading = line.match(/^#{1,4}\s+(.+)$/);
        if (heading) {
            out.push(`<div style="font-weight:700; margin-top:10px; color:var(--text-main);">${inlineNotes(heading[1])}</div>`);
            continue;
        }
        const bullet = line.match(/^[-*]\s+(.+)$/);
        if (bullet) {
            out.push(`<div style="display:flex; gap:8px; line-height:1.55;"><span style="color:var(--accent); flex-shrink:0;">•</span><span>${inlineNotes(bullet[1])}</span></div>`);
            continue;
        }
        out.push(`<div style="line-height:1.55;">${inlineNotes(line)}</div>`);
    }
    return out.join('') || '<div style="color:var(--text-muted);">No release notes are available.</div>';
}

function ensureModal(): boolean {
    if (overlay) return true;
    if (!document.body) return false;
    overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.id = 'update-modal';
    overlay.style.display = 'none';
    overlay.innerHTML = `
        <div class="modal-box" id="update-modal-box" style="width:680px; max-width:94vw; max-height:88vh; position:relative;">
            <div class="modal-header">
                <h3 id="update-modal-title" style="margin:0;"></h3>
                <button class="icon-btn" id="update-modal-x" title="Close"><i class="fas fa-times"></i></button>
            </div>
            <div id="update-modal-body" style="flex:1; min-height:0; overflow-y:auto; padding:0 24px 16px; display:flex; flex-direction:column; gap:10px; font-size:calc(13px + var(--font-offset)); color:var(--text-main); word-break:break-word; scrollbar-width:thin; scrollbar-color:var(--border) transparent;"></div>
            <div id="update-modal-footer" style="display:flex; justify-content:flex-end; gap:8px; flex-wrap:wrap; padding:12px 24px; border-top:1px solid var(--border);"></div>
        </div>`;
    document.body.appendChild(overlay);
    modalBox = overlay.querySelector<HTMLElement>('#update-modal-box');
    bodyEl = overlay.querySelector<HTMLElement>('#update-modal-body');
    titleEl = overlay.querySelector<HTMLElement>('#update-modal-title');
    footerEl = overlay.querySelector<HTMLElement>('#update-modal-footer');
    const closeButton = overlay.querySelector<HTMLButtonElement>('#update-modal-x');
    if (closeButton) closeButton.addEventListener('click', () => closeModal());
    closeOnOutsideClick(overlay, () => closeModal());
    return !!(bodyEl && titleEl && footerEl && modalBox);
}

function openModal(title: string, body: string, buttons: ModalButton[], onClose: (() => void) | null = null): void {
    if (!ensureModal()) return;
    closeHandler = onClose;
    titleEl!.textContent = title;
    bodyEl!.innerHTML = body;
    bodyEl!.scrollTop = 0;
    footerEl!.innerHTML = '';
    for (const item of buttons) {
        const button = document.createElement('button');
        button.className = 'btn' + (item.primary ? ' btn-primary' : '');
        button.textContent = item.label;
        button.addEventListener('click', item.onClick);
        footerEl!.appendChild(button);
    }
    overlay!.style.display = 'flex';
    if (!scrollbarsReady) {
        applyScrollbar(bodyEl!, modalBox!);
        scrollbarsReady = true;
    }
}

function closeModal(): void {
    if (busy) return;
    if (!overlay) return;
    overlay.style.display = 'none';
    const handler = closeHandler;
    closeHandler = null;
    if (handler) handler();
    if (pendingUpdate) {
        const info = pendingUpdate;
        pendingUpdate = null;
        window.setTimeout(() => showUpdateAvailable(info), 150);
    }
}

function setStatus(text: string): void {
    const el = document.getElementById('settings-update-status');
    if (el) el.textContent = text;
}

function showChecking(): void {
    openModal('Checking for updates', '<div style="color:var(--text-muted);">Contacting GitLab for the latest release...</div>', []);
}

function showUpToDate(): void {
    openModal(
        'Aria is up to date',
        `<div>You are running <strong>v${escHtml(currentVersion)}</strong>, the latest available version.</div>`,
        [{ label: 'Close', primary: true, onClick: closeModal }],
    );
}

function showCheckError(message: string): void {
    openModal(
        'Could not check for updates',
        `<div style="color:var(--text-muted); line-height:1.55;">${escHtml(message || 'The update service could not be reached.')}</div>`,
        [{ label: 'Close', primary: true, onClick: closeModal }],
    );
}

function showUpdateAvailable(info: UpdateInfo): void {
    const latest = String(info.latest || '');
    const size = formatBytes(Number(info.size) || 0);
    const reason = info.canInstall ? '' : `<div style="padding:8px 10px; border:1px solid #b8860b; background:#2d2410; border-radius:6px; color:#f5d78e; line-height:1.5;">${escHtml(info.installReason || 'Download the AppImage from the release page, then replace the old file manually.')}</div>`;
    const body = `
        <div>You are on <strong>v${escHtml(currentVersion)}</strong>. A newer release, <strong>v${escHtml(latest)}</strong>, is available${size ? ` (${escHtml(size)})` : ''}.</div>
        ${reason}
        <div style="margin-top:2px;">${renderNotes(String(info.notes || ''))}</div>`;
    const buttons: ModalButton[] = [{ label: 'Later', onClick: closeModal }];
    if (info.canInstall) {
        buttons.push({ label: 'Download and install', primary: true, onClick: () => { void beginInstall(info); } });
    } else {
        buttons.push({ label: 'Open release page', primary: true, onClick: () => bridge.openExternalUrl(String(info.releaseUrl || '')) });
    }
    openModal(`Update available: v${latest}`, body, buttons);
}

function progressBody(downloaded: number, total: number): void {
    if (!bodyEl) return;
    const fill = bodyEl.querySelector<HTMLElement>('#update-progress-fill');
    const text = bodyEl.querySelector<HTMLElement>('#update-progress-text');
    const pct = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0;
    if (fill) fill.style.width = `${pct}%`;
    if (text) {
        text.textContent = total > 0
            ? `${formatBytes(downloaded)} of ${formatBytes(total)} (${pct}%)`
            : `${formatBytes(downloaded)} downloaded`;
    }
}

function showInstallProgress(): void {
    openModal(
        'Installing update',
        `<div>Downloading the new AppImage. It will be verified before it replaces the current file.</div>
         <div style="height:8px; border-radius:4px; background:var(--bg-panel); overflow:hidden; margin-top:4px;">
             <div id="update-progress-fill" style="height:100%; width:0%; background:var(--accent); transition:width 0.15s ease;"></div>
         </div>
         <div id="update-progress-text" style="color:var(--text-muted); font-size:calc(12px + var(--font-offset));">Starting download...</div>`,
        [{ label: 'Cancel', onClick: cancelInstall }],
    );
}

function cancelInstall(): void {
    if (!installJobId) return;
    bridge.cancelUpdate(installJobId);
    const text = bodyEl?.querySelector<HTMLElement>('#update-progress-text');
    if (text) text.textContent = 'Cancelling...';
}

async function beginInstall(info: UpdateInfo): Promise<void> {
    busy = true;
    showInstallProgress();
    const job = bridge.installUpdate((downloaded: number, total: number) => progressBody(downloaded, total));
    installJobId = job.jobId;
    const result = parseJson<InstallResult>(await job.promise, { ok: false, error: 'The update download failed.' });
    busy = false;
    installJobId = '';
    if (result.cancelled) {
        showUpdateAvailable(info);
        return;
    }
    if (!result.ok) {
        showInstallError(info, String(result.error || 'The update download failed.'));
        return;
    }
    config.setAll({
        update_pending_version: String(result.version || info.latest || ''),
        update_pending_notes: String(result.notes || info.notes || ''),
    });
    config.save();
    if (result.installed) {
        showRestart(result);
    } else {
        showDownloaded(result);
    }
}

function showRestart(result: InstallResult): void {
    const version = String(result.version || '');
    setStatus('Update installed. Restart Aria to finish.');
    openModal(
        `Aria v${version} is ready`,
        `<div>The update was downloaded and verified. Restart Aria to start using v${escHtml(version)}.</div>
         <div style="color:var(--text-muted); line-height:1.55;">Your library and settings are kept. If you choose Later, the new version will start the next time you open Aria.</div>`,
        [
            { label: 'Later', onClick: closeModal },
            { label: 'Restart now', primary: true, onClick: () => { void restartNow(); } },
        ],
    );
}

function showDownloaded(result: InstallResult): void {
    const path = String(result.path || '');
    setStatus('Update downloaded.');
    const buttons: ModalButton[] = [{ label: 'Close', onClick: closeModal }];
    const api = window as any;
    if (path && api.bridge?.reveal_in_file_manager) {
        buttons.unshift({ label: 'Show folder', onClick: () => bridge.revealInFileManager(path) });
    }
    openModal(
        'Update downloaded',
        `<div>The new AppImage was downloaded and verified, but Aria could not replace the running file automatically.</div>
         <div style="color:var(--text-muted); line-height:1.55;">Move this file over your current AppImage, then restart Aria:</div>
         <div style="word-break:break-all; background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; padding:8px 10px; color:var(--text-main);">${escHtml(path)}</div>`,
        buttons,
    );
}

function showInstallError(info: UpdateInfo, message: string): void {
    openModal(
        'Update failed',
        `<div style="color:var(--text-muted); line-height:1.55;">${escHtml(message)}</div>`,
        [
            { label: 'Later', onClick: closeModal },
            { label: 'Try again', primary: true, onClick: () => { void beginInstall(info); } },
        ],
    );
}

async function restartNow(): Promise<void> {
    busy = true;
    const raw = await bridge.restartForUpdate();
    const result = parseJson<{ ok: boolean; error?: string }>(raw, { ok: false, error: 'Restart failed.' });
    if (result.ok) {
        if (bodyEl) bodyEl.innerHTML = '<div style="color:var(--text-muted);">Restarting Aria...</div>';
        if (footerEl) footerEl.innerHTML = '';
        return;
    }
    busy = false;
    openModal(
        'Could not restart',
        `<div style="color:var(--text-muted); line-height:1.55;">${escHtml(String(result.error || 'Restart failed.'))}</div>`,
        [{ label: 'Close', primary: true, onClick: closeModal }],
    );
}

async function showWhatsNew(): Promise<void> {
    if (!currentVersion) return;
    openModal('What\'s new', '<div style="color:var(--text-muted);">Loading release notes...</div>', []);
    const raw = await bridge.getUpdateNotes(currentVersion);
    const result = parseJson<NotesResult>(raw, { ok: false, error: 'Release notes are unavailable.' });
    const notes = result.ok ? String(result.notes || '') : '';
    openModal(
        `What's new in v${currentVersion}`,
        renderNotes(notes) + (!notes ? `<div style="color:var(--text-muted); margin-top:6px;">${escHtml(String(result.error || 'No release notes are available.'))}</div>` : ''),
        [{ label: 'Close', primary: true, onClick: closeModal }],
    );
}

async function showChangelog(notes: string): Promise<void> {
    openModal(
        `What's new in v${currentVersion}`,
        renderNotes(notes),
        [{ label: 'Close', primary: true, onClick: closeModal }],
        () => {
            config.setAll({
                update_last_seen_version: currentVersion,
                update_pending_version: '',
                update_pending_notes: '',
            });
            config.save();
        },
    );
}

async function maybeShowChangelog(): Promise<void> {
    const seen = String(config.get('update_last_seen_version', '') || '');
    const existingInstall = !!config.get('onboarding_complete', false);
    if (!seen && !existingInstall) {
        config.set('update_last_seen_version', currentVersion);
        config.save();
        return;
    }
    if (seen === currentVersion) return;
    const pendingVersion = String(config.get('update_pending_version', '') || '');
    const pendingNotes = String(config.get('update_pending_notes', '') || '');
    let notes = pendingVersion === currentVersion ? pendingNotes : '';
    if (!notes) {
        const raw = await bridge.getUpdateNotes(currentVersion);
        const result = parseJson<NotesResult>(raw, { ok: false });
        if (result.ok) notes = String(result.notes || '');
    }
    await showChangelog(notes);
}

async function runCheck(manual: boolean): Promise<void> {
    if (!bridgeAvailable()) return;
    if (checkInFlight) {
        if (manual) manualCheckQueued = true;
        await checkInFlight;
        return;
    }
    if (manual) showChecking();
    checkInFlight = (async () => {
        const raw = await bridge.checkForUpdates();
        const info = parseJson<UpdateInfo>(raw, { ok: false, error: 'The update service could not be reached.' });
        const showResult = manual || manualCheckQueued;
        manualCheckQueued = false;
        config.set('update_last_check', Date.now());
        config.save();
        if (!info.ok) {
            setStatus('Could not check for updates.');
            if (showResult) showCheckError(String(info.error || 'The update service could not be reached.'));
            return;
        }
        setStatus(info.updateAvailable ? `Update available: v${info.latest}` : `Aria is up to date (v${currentVersion}).`);
        if (info.updateAvailable) {
            if (showResult || !overlay || overlay.style.display === 'none') {
                showUpdateAvailable(info);
            } else {
                pendingUpdate = info;
            }
        } else if (showResult) {
            showUpToDate();
        }
    })();
    try {
        await checkInFlight;
    } finally {
        checkInFlight = null;
    }
}

function hideControls(): void {
    for (const id of ['settings-check-updates', 'settings-whats-new', 'settings-update-status', 'settings-auto-update-check']) {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    }
    const auto = document.getElementById('settings-auto-update-check');
    if (auto?.parentElement) auto.parentElement.style.display = 'none';
}

function bindAbout(): void {
    const checkButton = document.getElementById('settings-check-updates');
    if (checkButton) checkButton.addEventListener('click', () => { void runCheck(true); });
    const notesButton = document.getElementById('settings-whats-new');
    if (notesButton) notesButton.addEventListener('click', () => { void showWhatsNew(); });
    const auto = document.getElementById('settings-auto-update-check') as HTMLInputElement | null;
    if (auto) {
        auto.checked = config.get('update_auto_check', true) !== false;
        auto.addEventListener('change', () => {
            config.set('update_auto_check', auto.checked);
            config.save();
            if (auto.checked) void runCheck(false);
        });
    }
}

function scheduleAutoCheck(): void {
    window.setTimeout(() => {
        if (document.querySelector('.aria-onboarding')) {
            scheduleAutoCheck();
            return;
        }
        if (config.get('update_auto_check', true) === false) return;
        const last = Number(config.get('update_last_check', 0)) || 0;
        if (Date.now() - last >= CHECK_INTERVAL_MS) void runCheck(false);
    }, 8000);
}

async function init(): Promise<void> {
    if (initDone) return;
    initDone = true;
    if (isDemo() || !bridgeAvailable()) {
        hideControls();
        return;
    }
    currentVersion = String(await bridge.getAppVersion() || '');
    if (!currentVersion) {
        hideControls();
        return;
    }
    bindAbout();
    setStatus(`Aria v${currentVersion}`);
    await maybeShowChangelog();
    scheduleAutoCheck();
}

if (isDemo()) hideControls();

if (config.isLoaded()) {
    void init();
} else {
    document.addEventListener('config-loaded', () => { void init(); }, { once: true });
}
