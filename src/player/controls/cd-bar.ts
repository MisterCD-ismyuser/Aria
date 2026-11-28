// ── CD Player Bar - global transport while a CD is playing ──

import {
  subscribeCd,
  getCdState,
  type CdState,
} from "../cd-store.js";
import {
  cycleCdRepeat,
  ejectCd,
  nextCd,
  prevCd,
  seekCd,
  setCdVolume,
  stopCd,
  toggleCdPlay,
  toggleCdShuffle,
} from "../cd-actions.js";
import { fillVolumeSlider, fmt } from "./shared-bar.js";
import { volumeIconSvg, volumeTier } from "./volume-icons.js";
import { initEqButton } from "../../ui/eq.js";
import {
  cycleBarViz,
  destroyBarViz,
  getBarVizState,
  initBarViz,
  loadBarVizMode,
  updateBarVizVisibility,
} from "../../ui/global-bar-viz.js";
import { loadVisualizerCd, loadVisualizerCdFile, setVisualizerCdPlaying, stopVisualizerCd } from "../../ui/visualizer.ts";

let _unsub: (() => void) | null = null;
let _vizKey = "";
let _mounted = false;
let _lastVolTier = -1;
const _brokenCovers = new Set<string>();

const TEMPLATE = `
  <button class="icon-btn" id="cdp-bar-prev" title="Previous track"><i class="fas fa-backward-step"></i></button>
  <button class="play-btn" id="cdp-bar-play" title="Play / Pause"><i class="fas fa-play"></i></button>
  <button class="icon-btn" id="cdp-bar-next" title="Next track"><i class="fas fa-forward-step"></i></button>
  <button class="icon-btn" id="cdp-bar-stop" title="Stop CD"><i class="fas fa-stop"></i></button>
  <button class="icon-btn" id="cdp-bar-repeat" title="Repeat" style="position:relative;">
    <i class="fas fa-repeat"></i>
    <span id="cdp-bar-repeat-one" style="display:none; position:absolute; font-size:calc(7px + var(--font-offset)); font-weight:700; top:0; right:2px; pointer-events:none;">1</span>
  </button>
  <button class="icon-btn" id="cdp-bar-shuffle" title="Shuffle"><i class="fas fa-shuffle"></i></button>

  <div class="gpb-cover" style="width:28px; height:28px; border-radius:3px; overflow:hidden; flex-shrink:0; background:var(--bg-panel); display:flex; align-items:center; justify-content:center; margin:0 4px;">
    <i class="album-icon cdp-bar-cover-ph" style="width:100%; height:100%; background-color:var(--text-muted);"></i>
    <img class="cdp-bar-cover-img" src="" style="display:none; width:100%; height:100%; object-fit:cover;">
  </div>
  <div style="display:flex; flex-direction:column; min-width:100px; max-width:200px; padding:0 8px; overflow:hidden;">
    <div id="cdp-bar-title" style="font-size: calc(12px + var(--font-offset)); color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">Audio CD</div>
    <div id="cdp-bar-artist" style="font-size: calc(10px + var(--font-offset)); color:var(--text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;"></div>
  </div>

  <div style="display:flex; align-items:center; gap:0; flex:1; min-width:120px;">
    <div class="time-display" id="cdp-bar-time">0:00 / 0:00</div>
    <div class="progress-bar-container" style="flex:1; min-width:0;">
      <div class="progress-bar" id="cdp-bar-progress">
        <div class="progress-fill" id="cdp-bar-progress-fill"></div>
      </div>
    </div>
  </div>

  <div class="volume-control">
    <i id="cdp-bar-volume-icon">${volumeIconSvg(3)}</i>
    <input type="range" class="volume-slider" id="cdp-bar-volume" min="0" max="1" step="0.01" value="0.5">
  </div>

  <button class="icon-btn" id="cdp-bar-eq" title="Equalizer"><i class="fas fa-sliders"></i></button>
  <button class="icon-btn" id="cdp-bar-visualizer" title="Visualizer"><i class="fas fa-wave-square"></i></button>
  <button class="icon-btn" id="cdp-bar-eject" title="Eject"><i class="fas fa-eject"></i></button>
`;

function duration(ms: number): string {
  return fmt(ms || 0);
}

function render(state: CdState): void {
  const host = document.getElementById("cd-player-bar");
  if (!host) return;

  const playIcon = host.querySelector<HTMLElement>("#cdp-bar-play i");
  const playing = state.isPlaying || state.playerState === "playing";
  if (playIcon) playIcon.className = playing ? "fas fa-pause" : "fas fa-play";

  const cover = state.currentTrack?.cover_url || state.metadata?.cover_url || "";
  const img = host.querySelector<HTMLImageElement>(".cdp-bar-cover-img");
  const ph = host.querySelector<HTMLElement>(".cdp-bar-cover-ph");
  if (img && ph) {
    if (cover && !_brokenCovers.has(cover)) {
      if (img.dataset.src !== cover) {
        img.dataset.src = cover;
        img.src = cover;
      }
      img.style.display = "";
      ph.style.display = "none";
    } else {
      img.style.display = "none";
      ph.style.display = "";
      if (!cover) {
        img.removeAttribute("src");
        img.dataset.src = "";
      }
    }
  }

  const repeatBtn = host.querySelector<HTMLElement>("#cdp-bar-repeat");
  const repeatOne = host.querySelector<HTMLElement>("#cdp-bar-repeat-one");
  if (repeatBtn) {
    const repeating = state.repeat !== "off";
    repeatBtn.style.color = repeating ? "var(--accent)" : "";
    if (repeatOne) repeatOne.style.display = state.repeat === "one" ? "" : "none";
  }
  const shuffleBtn = host.querySelector<HTMLElement>("#cdp-bar-shuffle");
  if (shuffleBtn) {
    shuffleBtn.style.color = state.shuffle ? "var(--accent)" : "";
    shuffleBtn.classList.toggle("active", state.shuffle);
  }

  const title = host.querySelector<HTMLElement>("#cdp-bar-title");
  const artist = host.querySelector<HTMLElement>("#cdp-bar-artist");
  const track = state.currentTrack;
  const album = track?.album || state.metadata?.album || "";
  if (title) {
    title.textContent = track?.title || album || "Audio CD";
  }
  if (artist) {
    artist.textContent = track?.artist || state.metadata?.artist || "";
  }

  const total = state.durationMs || track?.duration_ms || 0;
  const time = host.querySelector<HTMLElement>("#cdp-bar-time");
  if (time) time.textContent = `${duration(state.positionMs)} / ${duration(total)}`;
  const fill = host.querySelector<HTMLElement>("#cdp-bar-progress-fill");
  if (fill) fill.style.width = total > 0 ? `${Math.min(100, (state.positionMs / total) * 100)}%` : "0%";

  const vol = host.querySelector<HTMLInputElement>("#cdp-bar-volume");
  if (vol && document.activeElement !== vol) {
    vol.value = String(state.volume);
    fillVolumeSlider(vol, state.volume);
    const tier = volumeTier(state.volume);
    if (tier !== _lastVolTier) {
      _lastVolTier = tier;
      const icon = host.querySelector<HTMLElement>("#cdp-bar-volume-icon");
      if (icon) icon.innerHTML = volumeIconSvg(tier);
    }
  }

  syncVisualizerFeed(state);
}

function syncVisualizerFeed(state: CdState): void {
  const visible = getBarVizState() !== "off";
  const track = state.currentTrack;
  if (!visible || !state.playerActive || !track) {
    if (_vizKey) {
      stopVisualizerCd();
      _vizKey = "";
    }
    return;
  }
  const feedUrl = track.stream_url || track.visualizer_url;
  if (!feedUrl) return;
  const key = `${feedUrl}|${track.stream_id}`;
  if (key !== _vizKey) {
    _vizKey = key;
    const start = track.stream_url
      ? Math.max(0, (Number(track.start_ms) || 0) + (Number(state.positionMs) || 0))
      : Math.max(0, Number(state.positionMs) || 0);
    if (track.stream_url) loadVisualizerCd(feedUrl, start, state.isPlaying);
    else loadVisualizerCdFile(feedUrl, start, state.isPlaying);
  } else {
    setVisualizerCdPlaying(state.isPlaying);
  }
}

const handleVizModeChange = (): void => {
  syncVisualizerFeed(getCdState());
};

function bind(host: HTMLElement): void {
  host.querySelector("#cdp-bar-prev")?.addEventListener("click", () => prevCd());
  host.querySelector("#cdp-bar-play")?.addEventListener("click", () => toggleCdPlay());
  host.querySelector("#cdp-bar-next")?.addEventListener("click", () => nextCd());
  host.querySelector("#cdp-bar-stop")?.addEventListener("click", () => stopCd());
  host.querySelector("#cdp-bar-repeat")?.addEventListener("click", () => cycleCdRepeat());
  host.querySelector("#cdp-bar-shuffle")?.addEventListener("click", () => toggleCdShuffle());
  host.querySelector("#cdp-bar-eject")?.addEventListener("click", () => ejectCd());
  host.querySelector("#cdp-bar-visualizer")?.addEventListener("click", () => {
    const next = cycleBarViz();
    updateBarVizVisibility(next !== "off");
    const btn = host.querySelector<HTMLElement>("#cdp-bar-visualizer");
    const icon = btn?.querySelector("i");
    if (btn && icon) {
      btn.classList.toggle("active", next !== "off");
      icon.className = next === "barred" ? "fas fa-chart-simple" : "fas fa-wave-square";
    }
    syncVisualizerFeed(getCdState());
  });
  const coverImg = host.querySelector<HTMLImageElement>(".cdp-bar-cover-img");
  coverImg?.addEventListener("error", () => {
    _brokenCovers.add(coverImg.dataset.src || "");
    coverImg.style.display = "none";
    const ph = host.querySelector<HTMLElement>(".cdp-bar-cover-ph");
    if (ph) ph.style.display = "";
  });

  const progress = host.querySelector<HTMLElement>("#cdp-bar-progress");
  progress?.addEventListener("click", (event) => {
    const state = getCdState();
    const total = state.durationMs;
    if (total <= 0) return;
    const rect = progress.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    seekCd(Math.round(ratio * total));
  });

  const vol = host.querySelector<HTMLInputElement>("#cdp-bar-volume");
  vol?.addEventListener("input", () => {
    const value = parseFloat(vol.value);
    fillVolumeSlider(vol, value);
    setCdVolume(value);
  });
}

export function mountCdBar(): void {
  if (_mounted) return;
  const host = document.getElementById("cd-player-bar");
  if (!host) return;
  host.innerHTML = TEMPLATE;
  bind(host);
  initEqButton(host);

  const existingCanvas = document.getElementById("gpb-bar-viz-canvas");
  if (!existingCanvas) {
    const canvas = document.createElement("div");
    canvas.id = "gpb-bar-viz-canvas";
    document.getElementById("global-player-bar")!.appendChild(canvas);
  }
  window.addEventListener("aria:bar-viz-changed", handleVizModeChange);
  void initBarViz(document.getElementById("gpb-bar-viz-canvas")!);
  updateBarVizVisibility(getBarVizState() !== "off");
  loadBarVizMode();
  const vizBtn = host.querySelector<HTMLElement>("#cdp-bar-visualizer");
  const vizIcon = vizBtn?.querySelector("i");
  const vizMode = getBarVizState();
  if (vizBtn) vizBtn.classList.toggle("active", vizMode !== "off");
  if (vizIcon) vizIcon.className = vizMode === "barred" ? "fas fa-chart-simple" : "fas fa-wave-square";

  _lastVolTier = -1;
  _unsub = subscribeCd(render);
  render(getCdState());
  syncVisualizerFeed(getCdState());
  requestAnimationFrame(() => syncVisualizerFeed(getCdState()));
  _mounted = true;
}

export function destroyCdBar(): void {
  window.removeEventListener("aria:bar-viz-changed", handleVizModeChange);
  stopVisualizerCd();
  _vizKey = "";
  try { destroyBarViz(); } catch {}
  if (_unsub) {
    _unsub();
    _unsub = null;
  }
  _mounted = false;
}
