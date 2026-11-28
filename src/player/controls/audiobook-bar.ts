// ── Audiobook Player Bar - controls for audiobook playback ──
//
// Handles: play/pause, speed (0.5-3x), EQ. Subscribes to audiobook queue.
// No prev/next/stop/repeat/shuffle/hearts/visualizer.

import * as bridge from "../../../bridge.js";
import { initEqButton } from "../../ui/eq.js";
import { subscribeAudiobook, getAudiobookState, getChapterPosition, setAudiobookState } from "../audiobook-queue.ts";
import { togglePlayPause, seekChapter, setSpeed, stopAudiobook, setAudiobookVolume, toggleAudiobookMute } from "../audiobook-queue-actions.ts";
import { fillVolumeSlider, fmt, mountSpeedDropdown, SpeedDropdownHandle } from "./shared-bar.js";
import { volumeIconSvg, volumeTier } from "./volume-icons.js";

let _unsub: (() => void) | null = null;
let _mounted = false;
let _speedHandle: SpeedDropdownHandle | null = null;

const AUDIOBOOK_TEMPLATE = `
    <button class="play-btn" id="gpb-play-pause" title="Play / Pause"><i class="fas fa-play"></i></button>
    <button class="icon-btn" id="gpb-stop" title="Stop Audiobook"><i class="fas fa-stop"></i></button>

    <div class="gpb-cover" style="width:28px; height:28px; border-radius:3px; overflow:hidden; flex-shrink:0; background:var(--bg-panel); display:flex; align-items:center; justify-content:center; margin:0 4px;">
        <i class="fas fa-book-open -gpb-cover-placeholder" style="font-size: calc(16px + var(--font-offset)); color:var(--text-muted);"></i>
        <img class="-gpb-cover-img" src="" style="display:none; width:100%; height:100%; object-fit:cover;">
    </div>
    <div style="display:flex; flex-direction:column; min-width:100px; max-width:200px; padding:0 8px; overflow:hidden;">
        <div id="gpb-title" style="font-size: calc(12px + var(--font-offset)); color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">No book loaded</div>
        <div id="gpb-artist" style="display:none; font-size: calc(10px + var(--font-offset)); color:var(--text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;"></div>
    </div>

    <div style="display:flex; align-items:center; gap:0; flex:1; min-width:120px;">
        <div class="time-display" id="gpb-time">0:00 / 0:00</div>
        <div class="progress-bar-container" style="flex:1; min-width:0;">
            <div class="progress-bar" id="gpb-progress">
                <div class="progress-fill" id="gpb-progress-fill"></div>
            </div>
        </div>
    </div>

    <div class="volume-control">
        <i id="gpb-volume-icon">${volumeIconSvg(3)}</i>
        <input type="range" class="volume-slider" id="gpb-volume" min="0" max="1" step="0.01" value="1">
    </div>

    <button class="icon-btn" id="gpb-eq" title="Equalizer"><i class="fas fa-sliders"></i></button>

    <div class="speed-dd" id="gpb-speed-dd"></div>
`;

export function mountAudiobookBar(): void {
    if (_mounted) return;
    const host = document.getElementById('audiobook-player-bar');
    if (!host) return;

    host.innerHTML = AUDIOBOOK_TEMPLATE;
    bindEvents(host);
    initEqButton(host);

    // Initialize the volume slider value + fill from the audiobook service
    const volEl = host.querySelector<HTMLInputElement>("#gpb-volume");
    if (volEl) {
        bridge.getAudiobookVolume().then((v: string) => {
            const vol = parseFloat(v);
            if (!isNaN(vol)) {
                volEl.value = String(vol);
                fillVolumeSlider(volEl, vol);
                updateVolumeIcon(host, vol);
                setAudiobookState({ volume: vol, lastVolume: vol });
            }
        });
    }

    _unsub = subscribeAudiobook(onAudiobookChange);
    onAudiobookChange(getAudiobookState());
    _mounted = true;
}

export function destroyAudiobookBar(): void {
    _speedHandle?.destroy();
    _speedHandle = null;
    if (_unsub) { _unsub(); _unsub = null; }
    _mounted = false;
}

function onAudiobookChange(s: any): void {
    const host = document.getElementById('audiobook-player-bar');
    if (!host) return;

    // Play / Pause
    const playBtn = host.querySelector<HTMLElement>("#gpb-play-pause i")!;
    if (playBtn) playBtn.className = s.isPlaying ? "fas fa-pause" : "fas fa-play";

    // Cover art
    const coverPh = host.querySelector<HTMLElement>(".-gpb-cover-placeholder");
    const coverImg = host.querySelector<HTMLImageElement>(".-gpb-cover-img");
    if (coverImg && coverPh) {
        if (s.bookCover) {
            const src = s.bookCover.startsWith("/") ? "/local" + encodeURI(s.bookCover) : "/local/" + encodeURI(s.bookCover);
            coverImg.src = src;
            coverImg.style.display = "";
            coverPh.style.display = "none";
        } else {
            coverImg.style.display = "none";
            coverPh.style.display = "";
        }
    }

    // Track info
    const titleEl = host.querySelector("#gpb-title");
    const artistEl = host.querySelector<HTMLElement>("#gpb-artist");
    if (titleEl) titleEl.textContent = s.bookTitle || "No book loaded";
    if (artistEl) {
        artistEl.textContent = s.bookAuthor || "";
        artistEl.style.display = s.bookAuthor ? "" : "none";
    }

    // Time - chapter-relative
    const timeEl = host.querySelector("#gpb-time");
    const { pos, dur } = getChapterPosition();
    if (timeEl) timeEl.textContent = `${fmt(pos)} / ${fmt(dur)}`;

    // Progress
    const fill = host.querySelector<HTMLElement>("#gpb-progress-fill");
    if (fill) fill.style.width = dur > 0 ? (pos / dur * 100) + "%" : "0%";

    // Speed - custom dropdown; reflect external speed changes (e.g. MPRIS
    // rate) in the label.
    if (_speedHandle) _speedHandle.update(s.speed);

    // Volume - sync from the store (updated by in-app or MPRIS changes).
    // Guard on activeElement so a drag in progress isn't fought.
    if (s.volume != null) {
        const volEl = host.querySelector<HTMLInputElement>("#gpb-volume");
        if (volEl && document.activeElement !== volEl) {
            const vol = Number(s.volume);
            volEl.value = String(vol);
            fillVolumeSlider(volEl, vol);
            updateVolumeIcon(host, vol);
        }
    }
}

function bindEvents(host: HTMLElement): void {
    host.querySelector("#gpb-play-pause")!.addEventListener("click", () => togglePlayPause());
    host.querySelector("#gpb-stop")!.addEventListener("click", () => stopAudiobook());

    // Progress bar click
    const bar = host.querySelector<HTMLElement>("#gpb-progress")!;
    bar.addEventListener("click", (e) => {
        const { dur } = getChapterPosition();
        if (dur <= 0) return;
        const r = bar.getBoundingClientRect();
        if (!r.width) return;
        const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
        seekChapter(Math.floor(ratio * dur));
    });

    // Volume - throttle the bridge call so a drag doesn't spam audiobookSetVolume
    // per input event; the visual (fill/icon/label) updates immediately.
    let _abVolTimer: ReturnType<typeof setTimeout> | null = null;
    let _abVolPending = 0;
    const flushAbVolume = () => {
        if (bridge.isReady()) setAudiobookVolume(_abVolPending);
        _abVolTimer = null;
    };
    host.querySelector<HTMLInputElement>("#gpb-volume")!.addEventListener("input", (e) => {
        const el = e.target as HTMLInputElement;
        const v = parseFloat(el.value);
        fillVolumeSlider(el, v);
        updateVolumeIcon(host, v);
        _abVolPending = v;
        if (!_abVolTimer) _abVolTimer = setTimeout(flushAbVolume, 80);
    });

    // Volume - wheel behaves exactly like dragging the slider: update the
    // visual per event (instant), throttle only the bridge call.
    const abVolEl = host.querySelector<HTMLInputElement>("#gpb-volume")!;
    const abVolControl = host.querySelector<HTMLElement>(".volume-control");
    if (abVolControl) {
        abVolControl.addEventListener("wheel", (e) => {
            e.preventDefault();
            const cur = parseFloat(abVolEl.value);
            if (isNaN(cur)) return;
            const dir = e.deltaY < 0 ? 1 : -1;
            const factor = Math.max(1, Math.round(Math.abs(e.deltaY) / 100));
            const v = Math.max(0, Math.min(1, cur + dir * factor * 0.05));
            abVolEl.value = String(v);
            fillVolumeSlider(abVolEl, v);
            updateVolumeIcon(host, v);
            _abVolPending = v;
            if (!_abVolTimer) _abVolTimer = setTimeout(flushAbVolume, 80);
        });
    }
    host.querySelector("#gpb-volume-icon")!.addEventListener("click", () => {
        toggleAudiobookMute();
    });

    // Speed - custom dropdown (native select popups close on mouse-up in
    // Qt WebEngine, so this one is controlled explicitly).
    _speedHandle?.destroy();
    _speedHandle = mountSpeedDropdown(host, {
        options: [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3],
        getSpeed: () => getAudiobookState().speed,
        setSpeed: (v) => setSpeed(v),
    });
}

function updateVolumeIcon(host: HTMLElement, v: number): void {
    const icon = host.querySelector<HTMLElement>("#gpb-volume-icon");
    if (icon) icon.innerHTML = volumeIconSvg(volumeTier(v));
}
