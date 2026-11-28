// ── Music Player Bar - controls for music/editor playback ──
//
// Handles: prev/play/next/stop, shuffle/repeat, hearts, speed (0.5-1.5x),
// visualizer, EQ. Subscribes to player store and queue store.

import { getState, subscribe, PlayerStoreState } from "../store.js";
import * as service from "../service.js";
import * as config from "../../../config.js";
import * as bridge from "../../../bridge.js";
import { advance, previous, shuffle, hasUpcoming, hasPrevious, getQueueState, removeAt } from "../queue.js";
import { skipAutoAdvance } from "../bridge-adapter.js";
import { S } from "../../../state.js";
import { initEqButton } from "../../ui/eq.js";
import { cycleBarViz, initBarViz, updateBarVizVisibility, getBarVizState, loadBarVizMode, destroyBarViz } from "../../ui/global-bar-viz.js";
import { fillVolumeSlider, toggleMute, setLastVolume, fmt, mountSpeedDropdown, SpeedDropdownHandle } from "./shared-bar.js";
import { volumeIconSvg, volumeTier } from "./volume-icons.js";

let _unsub: (() => void) | null = null;
let _mounted = false;
let _isEditor = false;
let _lastVolTier = -1;
const _brokenCovers = new Set<string>();
let _speedHandle: SpeedDropdownHandle | null = null;

const EDITOR_TEMPLATE = `
    <button class="play-btn" id="gpb-play-pause" title="Play / Pause"><i class="fas fa-play"></i></button>
    <button class="icon-btn" id="gpb-stop" title="Stop"><i class="fas fa-stop"></i></button>

    <div style="display:flex; gap:4px; border-left:1px solid var(--border); border-right:1px solid var(--border); padding:0 8px; margin:0 4px;">
        <button class="icon-btn" id="gpb-repeat-word" title="Loop current word" style="position:relative;">
            <i class="fas fa-font" style="font-size: calc(12px + var(--font-offset));"></i>
            <span style="position:absolute; bottom:4px; right:2px; font-size:calc(7px + var(--font-offset)); font-weight:700;">W</span>
        </button>
        <button class="icon-btn" id="gpb-repeat-line" title="Loop current line" style="position:relative;">
            <i class="fas fa-align-left" style="font-size: calc(12px + var(--font-offset));"></i>
            <span style="position:absolute; bottom:4px; right:2px; font-size:calc(7px + var(--font-offset)); font-weight:700;">L</span>
        </button>
        <button class="icon-btn" id="gpb-repeat-song" title="Repeat song"><i class="fas fa-redo"></i></button>
    </div>

    <div class="gpb-cover" style="width:28px; height:28px; border-radius:3px; overflow:hidden; flex-shrink:0; background:var(--bg-panel); display:flex; align-items:center; justify-content:center; margin:0 4px;">
        <i class="album-icon -gpb-cover-placeholder"></i>
        <img class="-gpb-cover-img" src="" style="display:none; width:100%; height:100%; object-fit:cover;">
    </div>
    <div class="gpb-track-meta" style="display:flex; flex-direction:column;">
        <div id="gpb-title" style="font-size: calc(12px + var(--font-offset)); color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">No track loaded</div>
        <div id="gpb-artist" style="display:none; font-size: calc(10px + var(--font-offset)); color:var(--text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;"></div>
    </div>

    <div class="gpb-progress-group" style="display:flex; align-items:center; gap:0;">
        <div class="time-display" id="gpb-time">00:00 / 00:00</div>
        <div class="progress-bar-container" style="flex:1; min-width:0;">
            <div class="progress-bar" id="gpb-progress">
                <div class="progress-fill" id="gpb-progress-fill"></div>
            </div>
        </div>
        <button id="gpb-radio-live" class="radio-live-btn"><span class="live-dot"></span>Live</button>
    </div>

    <div class="volume-control">
        <i id="gpb-volume-icon">${volumeIconSvg(3)}</i>
        <input type="range" class="volume-slider" id="gpb-volume" min="0" max="1" step="0.01" value="1">
    </div>

    <button class="icon-btn" id="gpb-eq" title="Equalizer"><i class="fas fa-sliders"></i></button>

    <button class="icon-btn" id="gpb-visualizer" title="Visualizer"><i class="fas fa-wave-square"></i></button>

    <div id="gpb-metadata-progress" style="display:none; font-size: calc(11px + var(--font-offset)); color:var(--accent); padding:0 8px; white-space:nowrap; border-left:1px solid var(--border);">Scanning…</div>

    <div class="speed-dd" id="gpb-speed-dd" style="display:none;"></div>
`;
const LIBRARY_TEMPLATE = `
    <button class="icon-btn" id="gpb-prev" title="Previous"><i class="fas fa-backward-step"></i></button>
    <button class="play-btn" id="gpb-play-pause" title="Play / Pause"><i class="fas fa-play"></i></button>
    <button class="icon-btn" id="gpb-next" title="Next"><i class="fas fa-forward-step"></i></button>
    <button class="icon-btn" id="gpb-stop" title="Stop"><i class="fas fa-stop"></i></button>

    <button class="icon-btn" id="gpb-repeat" title="Repeat" style="position:relative;">
        <i class="fas fa-repeat"></i>
        <span id="gpb-repeat-one" style="display:none; position:absolute; font-size: calc(7px + var(--font-offset)); font-weight:700; top:0px; right:2px; pointer-events:none;">1</span>
    </button>
    <button class="icon-btn" id="gpb-shuffle" title="Shuffle"><i class="fas fa-shuffle"></i></button>

    <div class="gpb-cover" style="width:28px; height:28px; border-radius:3px; overflow:hidden; flex-shrink:0; background:var(--bg-panel); display:flex; align-items:center; justify-content:center; margin:0 4px;">
        <i class="album-icon -gpb-cover-placeholder"></i>
        <img class="-gpb-cover-img" src="" style="display:none; width:100%; height:100%; object-fit:cover;">
    </div>
    <div class="gpb-track-meta" style="display:flex; flex-direction:column;">
        <div id="gpb-title" style="font-size: calc(12px + var(--font-offset)); color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">No track loaded</div>
        <div id="gpb-artist" style="display:none; font-size: calc(10px + var(--font-offset)); color:var(--text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;"></div>
    </div>

    <div class="gpb-progress-group" style="display:flex; align-items:center; gap:0;">
        <div class="time-display" id="gpb-time">00:00 / 00:00</div>
        <div class="progress-bar-container" style="flex:1; min-width:0;">
            <div class="progress-bar" id="gpb-progress">
                <div class="progress-fill" id="gpb-progress-fill"></div>
            </div>
        </div>
        <button id="gpb-radio-live" class="radio-live-btn"><span class="live-dot"></span>Live</button>
    </div>

    <div class="gpb-hearts" style="display:flex; gap:4px; padding:0 6px; flex-shrink:0;">
        <span id="gpb-heart-like" class="heart-icon" data-rating="2" title="Like"><i class="fas fa-heart"></i></span>
        <span id="gpb-heart-dislike" class="heart-icon" data-rating="1" title="Dislike"><i class="fas fa-heart-crack"></i></span>
    </div>

    <div class="volume-control">
        <i id="gpb-volume-icon">${volumeIconSvg(3)}</i>
        <input type="range" class="volume-slider" id="gpb-volume" min="0" max="1" step="0.01" value="1">
    </div>

    <button class="icon-btn" id="gpb-eq" title="Equalizer"><i class="fas fa-sliders"></i></button>

    <button class="icon-btn" id="gpb-visualizer" title="Visualizer"><i class="fas fa-wave-square"></i></button>

    <div id="gpb-metadata-progress" style="display:none; font-size: calc(11px + var(--font-offset)); color:var(--accent); padding:0 8px; white-space:nowrap; border-left:1px solid var(--border);">Scanning…</div>

    <div class="speed-dd" id="gpb-speed-dd" style="display:none;"></div>
`;

export function mountMusicBar(): void {
    if (_mounted) return;
    const host = document.getElementById('music-player-bar');
    if (!host) return;

    _isEditor = (window.location.hash || '').startsWith('#/editor');
    host.innerHTML = _isEditor ? EDITOR_TEMPLATE : LIBRARY_TEMPLATE;
    bindEvents(host);
    initEqButton(host);

    // Preserve/create mini visualizer canvas (keep at .player-controls level, safe from innerHTML)
    const existingCanvas = document.getElementById('gpb-bar-viz-canvas');
    if (!existingCanvas) {
        const canvas = document.createElement('div');
        canvas.id = 'gpb-bar-viz-canvas';
        document.getElementById('global-player-bar')!.appendChild(canvas);
    }
    void initBarViz(document.getElementById('gpb-bar-viz-canvas')!);
    updateBarVizVisibility(getBarVizState() !== 'off');
    loadBarVizMode();

    // Rebuild on hashchange (editor vs library mode)
    window.addEventListener('hashchange', _onHashChange);

    _unsub = subscribe(onStoreChange);
    onStoreChange(getState());
    _mounted = true;
}

function _onHashChange(): void {
    const host = document.getElementById('music-player-bar');
    if (!host) return;
    const wasEditor = _isEditor;
    _isEditor = (window.location.hash || '').startsWith('#/editor');
    if (_isEditor !== wasEditor) {
        // Mode changed - rebuild
        host.innerHTML = _isEditor ? EDITOR_TEMPLATE : LIBRARY_TEMPLATE;
        bindEvents(host);
        initEqButton(host);
        onStoreChange(getState());
    }
}

export function destroyMusicBar(): void {
    try { destroyBarViz(); } catch {}
    _speedHandle?.destroy();
    _speedHandle = null;
    if (_unsub) { _unsub(); _unsub = null; }
    window.removeEventListener('hashchange', _onHashChange);
    _mounted = false;
}

function onStoreChange(s: PlayerStoreState): void {
    const host = document.getElementById('music-player-bar');
    if (!host) return;

    const isRadioActive = document.body.classList.contains('radio-active');

    // Play / Pause - always update (radio handles its own icon override)
    const playBtn = host.querySelector<HTMLElement>("#gpb-play-pause i")!;
    if (playBtn && !isRadioActive) playBtn.className = s.isPlaying ? "fas fa-pause" : "fas fa-play";

    // Volume - always update (shared between radio and library)
    const vol = host.querySelector<HTMLInputElement>("#gpb-volume");
    if (vol && document.activeElement !== vol) {
        vol.value = String(s.volume);
        fillVolumeSlider(vol, s.volume);
    }
    // Only rebuild the icon when the volume tier actually changes.
    const tier = volumeTier(s.volume);
    if (tier !== _lastVolTier) {
        _lastVolTier = tier;
        const volIcon = host.querySelector<HTMLElement>("#gpb-volume-icon");
        if (volIcon) volIcon.innerHTML = volumeIconSvg(tier);
    }

    // Skip library track updates when radio is active
    if (isRadioActive) {
        // Only update repeat buttons in radio mode (hidden by CSS anyway)
        return;
    }

    // Time
    const timeEl = host.querySelector("#gpb-time");
    if (timeEl) timeEl.textContent = `${fmt(s.positionMs)} / ${fmt(s.track?.durationMs ?? 0)}`;

    // Progress
    const fill = host.querySelector<HTMLElement>("#gpb-progress-fill");
    const dur = s.track?.durationMs ?? 0;
    if (fill) fill.style.width = dur > 0 ? (s.positionMs / dur * 100) + "%" : "0%";

    // Track info
    const titleEl = host.querySelector("#gpb-title");
    const artistEl = host.querySelector<HTMLElement>("#gpb-artist");
    if (titleEl) titleEl.textContent = s.track ? (s.track.title || "(untitled)") : "No track loaded";
    if (artistEl) {
        artistEl.textContent = s.track ? (s.track.artist || "") : "";
        artistEl.style.display = s.track && s.track.artist ? "" : "none";
    }

    // Cover art
    const coverPh = host.querySelector<HTMLElement>(".-gpb-cover-placeholder");
    const coverImg = host.querySelector<HTMLImageElement>(".-gpb-cover-img");
    if (coverImg && coverPh) {
        const artPath = s.track?.artPath && s.track.artPath !== 'not-found' ? s.track.artPath : "";
        const src = artPath
            ? (artPath.startsWith("/") ? "/local" + encodeURI(artPath) : "/local/" + encodeURI(artPath))
            : "";
        if (src && !_brokenCovers.has(src)) {
            if (coverImg.dataset.src !== src) {
                coverImg.dataset.src = src;
                coverImg.src = src;
            }
            coverImg.style.display = "";
            coverPh.style.display = "none";
        } else {
            coverImg.style.display = "none";
            coverPh.style.display = "";
            if (!src) {
                coverImg.removeAttribute("src");
                coverImg.dataset.src = "";
            }
        }
    }

    // Repeat
    const repBtn = host.querySelector<HTMLElement>("#gpb-repeat");
    const repOne = host.querySelector<HTMLElement>("#gpb-repeat-one");
    if (repBtn) {
        if (s.repeat.mode === "song") {
            repBtn.style.color = "var(--accent)";
            if (repOne) repOne.style.display = "";
        } else if (s.repeat.mode === "playlist") {
            repBtn.style.color = "var(--accent)";
            if (repOne) repOne.style.display = "none";
        } else {
            repBtn.style.color = "";
            if (repOne) repOne.style.display = "none";
        }
    }

    // Editor repeat buttons
    if (_isEditor) {
        const repWord = host.querySelector<HTMLElement>("#gpb-repeat-word");
        const repLine = host.querySelector<HTMLElement>("#gpb-repeat-line");
        const repSong = host.querySelector<HTMLElement>("#gpb-repeat-song");
        if (repWord) repWord.style.color = s.repeat.mode === "word" ? "var(--accent)" : "";
        if (repLine) repLine.style.color = s.repeat.mode === "line" ? "var(--accent)" : "";
        if (repSong) repSong.style.color = s.repeat.mode === "song" ? "var(--accent)" : "";
    }

    // Speed - only show in editor mode
    if (_speedHandle) {
        _speedHandle.setVisible(_isEditor);
        _speedHandle.update(s.speed);
    }
}

function bindEvents(host: HTMLElement): void {
    const coverImg = host.querySelector<HTMLImageElement>(".-gpb-cover-img");
    coverImg?.addEventListener("error", () => {
        _brokenCovers.add(coverImg.dataset.src || "");
        coverImg.style.display = "none";
        const ph = host.querySelector<HTMLElement>(".-gpb-cover-placeholder");
        if (ph) ph.style.display = "";
    });

    host.querySelector("#gpb-play-pause")!.addEventListener("click", () => {
        if (document.body.classList.contains('radio-active')) {
            import('../../ui/radio-browser.ts').then(m => m.toggleRadio());
        } else {
            service.togglePlay();
        }
    });
    host.querySelector("#gpb-stop")!.addEventListener("click", () => {
        if (document.body.classList.contains('radio-active')) {
            import('../../ui/radio-browser.ts').then(m => m.stopRadio()).then(() => {
                onStoreChange(getState());
            });
        } else {
            service.stop();
        }
    });

    // Prev
    host.querySelector("#gpb-prev")?.addEventListener("click", () => {
        if (config.get("previous_restart", false)) {
            const s = getState();
            if (s.track && s.positionMs > 2000) {
                service.seek(0);
                return;
            }
        }
        if (hasPrevious()) {
            skipAutoAdvance();
            const item = previous();
            if (item) {
                service.updateTrackMeta(item.artist, item.album);
                service.updateTrackArt(item.cover_art_path);
                service.loadTrack(item.file_path);
                service.play();
            }
        }
    });

    // Next
    host.querySelector("#gpb-next")?.addEventListener("click", () => {
        if (hasUpcoming()) {
            skipAutoAdvance();
            const item = advance();
            if (item) {
                service.updateTrackMeta(item.artist, item.album);
                service.updateTrackArt(item.cover_art_path);
                service.loadTrack(item.file_path);
                service.play();
            }
        }
    });

    // Repeat
    host.querySelector("#gpb-repeat")?.addEventListener("click", () => {
        const modes = ["off", "song", "playlist"] as const;
        const s = getState();
        const cur = s.repeat.mode;
        const next = modes[(modes.indexOf(cur as any) + 1) % modes.length];
        service.setRepeat(next as any);
    });

    // Shuffle (one-shot reorder - notify Python so the MPRIS widget can
    // flash its shuffle button as confirmation)
    host.querySelector("#gpb-shuffle")?.addEventListener("click", () => {
        shuffle();
        bridge.notifyShuffle();
    });

    // Editor repeat buttons
    host.querySelector("#gpb-repeat-word")?.addEventListener("click", () => {
        const s = getState();
        if (s.repeat.mode === "word") {
            service.setRepeat("off");
        } else {
            const curLine = S.activeLineId;
            if (curLine != null && S.lines[curLine]) {
                const line = S.lines[curLine];
                if (line.words && line.words.length > 0) {
                    const wordIdx = S.wordCursor ?? 0;
                    const word = line.words[Math.min(wordIdx, line.words.length - 1)];
                    if (word) {
                        service.setRepeat("word", null, { startMs: word.startMs, endMs: word.endMs });
                    }
                }
            }
        }
    });

    host.querySelector("#gpb-repeat-line")?.addEventListener("click", () => {
        const s = getState();
        if (s.repeat.mode === "line") {
            service.setRepeat("off");
        } else {
            const curLine = S.activeLineId;
            if (curLine != null && S.lines[curLine]) {
                const line = S.lines[curLine];
                service.setRepeat("line", line.id, { startMs: line.startMs, endMs: line.endMs });
            }
        }
    });

    host.querySelector("#gpb-repeat-song")?.addEventListener("click", () => {
        const s = getState();
        service.setRepeat(s.repeat.mode === "song" ? "off" : "song");
    });

    // Volume
    host.querySelector<HTMLInputElement>("#gpb-volume")!.addEventListener("input", (e) => {
        const el = e.target as HTMLInputElement;
        const v = parseFloat(el.value);
        service.setVolume(v);
        setLastVolume(v);
        fillVolumeSlider(el, v);
    });
    host.querySelector("#gpb-volume-icon")!.addEventListener("click", () => {
        const s = getState();
        toggleMute(service, s.volume);
    });
    // Volume - wheel updates the visual per event (instant, like dragging) but
    // coalesces the store/bridge call to ~every 60ms. Every wheel event
    // otherwise triggers a full player-store round-trip (music bar + library
    // sidebar re-render), which is what made the wheel feel laggy. The icon is
    // handled by onStoreChange's tier cache.
    const volEl = host.querySelector<HTMLInputElement>("#gpb-volume");
    const volControl = host.querySelector<HTMLElement>(".volume-control");
    if (volEl && volControl) {
        let _wheelPending: number | null = null;
        let _wheelTimer: ReturnType<typeof setTimeout> | null = null;
        const flushWheelVolume = () => {
            _wheelTimer = null;
            if (_wheelPending !== null) {
                service.setVolume(_wheelPending);
                _wheelPending = null;
            }
        };
        volControl.addEventListener("wheel", (e) => {
            e.preventDefault();
            const cur = parseFloat(volEl.value);
            if (isNaN(cur)) return;
            const dir = e.deltaY < 0 ? 1 : -1;
            const factor = Math.max(1, Math.round(Math.abs(e.deltaY) / 100));
            const v = Math.max(0, Math.min(1, cur + dir * factor * 0.05));
            volEl.value = String(v);
            fillVolumeSlider(volEl, v);
            _wheelPending = v;
            if (!_wheelTimer) _wheelTimer = setTimeout(flushWheelVolume, 60);
        });
    }

    // Speed - custom dropdown (native select popups close on mouse-up in
    // Qt WebEngine, so this one is controlled explicitly).
    _speedHandle?.destroy();
    _speedHandle = mountSpeedDropdown(host, {
        options: [0.5, 0.75, 1, 1.25, 1.5],
        getSpeed: () => getState().speed,
        setSpeed: (v) => service.setSpeed(v),
    });

    // Progress bar: click + drag to seek
    const bar = host.querySelector<HTMLElement>("#gpb-progress")!;
    let seeking = false;
    const seekAt = (clientX: number) => {
        const isRadio = document.body.classList.contains('radio-active');
        const r = bar.getBoundingClientRect();
        if (!r.width) return;
        const ratio = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
        if (isRadio) {
            import('../../ui/radio-browser.ts').then(m => m.seekRadio(ratio));
            return;
        }
        const s = getState();
        if (!s.track || s.track.durationMs <= 0) return;
        service.seek(Math.floor(ratio * s.track.durationMs));
    };
    bar.addEventListener("pointerdown", (e) => {
        seeking = true;
        bar.setPointerCapture?.(e.pointerId);
        seekAt(e.clientX);
    });
    bar.addEventListener("pointermove", (e) => {
        if (!seeking) return;
        seekAt(e.clientX);
    });
    const stopSeek = () => { seeking = false; };
    bar.addEventListener("pointerup", stopSeek);
    bar.addEventListener("pointercancel", stopSeek);

    // Visualizer
    host.querySelector("#gpb-visualizer")?.addEventListener("click", () => {
        const next = cycleBarViz();
        updateBarVizVisibility(next !== 'off');
        const btn = host.querySelector("#gpb-visualizer");
        if (!btn) return;
        const icon = btn.querySelector('i')!;
        btn.classList.toggle('active', next !== 'off');
        if (next === 'barred') {
            icon.className = 'fas fa-chart-simple';
        } else {
            icon.className = 'fas fa-wave-square';
        }
    });

    // Hearts
    host.querySelector("#gpb-heart-like")?.addEventListener("click", () => {
        if (document.body.classList.contains('radio-active')) {
            import('../../ui/radio-browser.ts').then(m => m.toggleCurrentStationFavorite());
        } else {
            _onHeartClick(2);
        }
    });
    host.querySelector("#gpb-heart-dislike")?.addEventListener("click", () => _onHeartClick(1));
}

function _onHeartClick(rating: number) {
    const s = getState();
    if (!s.track || s.track.id == null) return;
    const qs = getQueueState();
    const cur = s.track.id != null && qs.currentIndex >= 0 && qs.currentIndex < qs.items.length
        ? qs.items[qs.currentIndex] : null;
    const curRating = cur?.rating ?? 0;
    const newRating = curRating === rating ? 0 : rating;
    bridge.setSongRating(s.track.id!, newRating);
    if (cur) cur.rating = newRating;
    document.dispatchEvent(new Event('library-songs-changed'));

    if (rating === 1 && newRating === 1) {
        skipAutoAdvance();
        const item = advance();
        if (item) {
            service.updateTrackMeta(item.artist, item.album);
            service.updateTrackArt(item.cover_art_path);
            service.loadTrack(item.file_path);
            service.play();
            const qs2 = getQueueState();
            if (qs2.currentIndex > 0) removeAt(qs2.currentIndex - 1);
        } else {
            service.stop();
            removeAt(qs.currentIndex);
        }
    }
}
