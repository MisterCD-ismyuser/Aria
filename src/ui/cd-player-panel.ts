// ── CD now-playing panel ──
//
// Reuses the library queue's current-card / row styling so a CD looks like
// normal library playback. Transport lives in the global CD bar; this panel
// only shows the current track and the disc's track list.

import * as bridge from "../../bridge.js";
import {
  subscribeCd,
  getCdState,
  type CdMetadata,
  type CdState,
} from "../player/cd-store.js";
import { addCdFilesToQueue, addCdTracksToQueue, playCdFile, playCdQueueIndex, removeCdFileQueueIndex, removeCdTrackQueueIndex, reorderCdFileQueue, reorderCdTrackQueue, watchCdBridge } from "../player/cd-actions.js";
import { applyScrollbar } from "./scrollbar.js";
import { fmt } from "../player/controls/shared-bar.js";
import { isLyricsVisible, setLyricsVisible } from "./lyrics-overlay.ts";

let _mounted = false;
let _unsub: (() => void) | null = null;
let _unwatch: (() => void) | null = null;
let _visible = false;
let _lastCover = "";
let _lastListKey = "";
let _lastScrollKey = "";
let _dragFrom = -1;
let _dragTo = -1;
let _dragDropped = false;
let _dragLeftQueue = false;

const TEMPLATE = `
  <div class="lmp-current-card cdp-library-card">
    <div class="lmp-header-row">
      <span class="lmp-header-title">Now Playing</span>
      <div class="lmp-header-actions">
        <button id="cdp-lyrics-toggle" class="lmp-icon-btn" title="Toggle Lyrics"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" style="width:14px;height:14px"><path d="M217.144 182.764 12.287 424.418c-17.482 20.622-16.145 53.137 2.972 72.254 19.117 19.116 51.712 20.551 72.434 3.185L331.484 295.55z" fill="currentColor" opacity="0.8"/><path d="M217.144 182.764c8.149 25.448 22.316 49.386 42.511 69.581 20.788 20.788 45.544 35.183 71.828 43.206l48.721-40.83-121.249-121.277z" fill="currentColor" opacity="0.5"/><circle cx="382.254" cy="129.746" r="129.745" fill="currentColor"/></svg></button>
      </div>
    </div>
    <div class="lmp-card-meta">
      <div class="lmp-cover lmp-cover-lg">
        <i class="album-icon lmp-cover-icon"></i>
        <img class="lmp-cover-img" src="" alt="" style="display:none;">
      </div>
      <div class="lmp-card-meta-text">
        <div class="lmp-card-title">Audio CD</div>
        <div class="lmp-card-artist-row">
          <span class="lmp-card-artist"></span>
          <span class="lmp-card-time">0:00</span>
        </div>
        <div class="lmp-card-album"></div>
      </div>
    </div>
  </div>
  <div class="cdp-queue-list" id="cdp-queue-list"></div>
`;

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => {
    switch (c) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&#39;";
    }
  });
}

function localArtUrl(path: string): string {
  return path ? "/local" + path.split("/").map(encodeURIComponent).join("/") : "";
}

function trackDuration(track: any): string {
  return fmt(Number(track?.duration_ms) || 0);
}

function trackTitle(meta: CdMetadata | null, track: any): string {
  if (!track) return "Track";
  const tm = meta?.found ? meta.tracks[String(track.number)] : null;
  return tm?.title || track.title || `Track ${track.number}`;
}

function trackArtist(meta: CdMetadata | null, track: any): string {
  const tm = meta?.found ? meta.tracks[String(track.number)] : null;
  return tm?.artist || meta?.artist || "";
}

function currentMeta(state: CdState): CdMetadata | null {
  const drive = state.activeDrive;
  if (!drive) return null;
  return state.metadata?.disc_id === drive.disc_id ? state.metadata : null;
}

function renderQueue(state: CdState): void {
  const list = document.getElementById("cdp-queue-list");
  if (!list) return;
  const drive = state.activeDrive;
  const meta = currentMeta(state);
  const fileQueue = state.fileQueueActive ? state.fileQueue : [];
  const trackQueue = state.trackQueueActive ? state.trackQueue : [];
  const usingFiles = fileQueue.length > 0;
  const usingTracks = !usingFiles && trackQueue.length > 0;
  const queue: any[] = usingFiles ? fileQueue : usingTracks ? trackQueue : (drive?.tracks || []);
  const key = [
    usingFiles ? "files" : usingTracks ? "tracks" : "disc",
    fileQueue.map((file: any) => file.file_path || "").join("|"),
    fileQueue.map((file: any) => file.cover_art_path || "").join("|"),
    trackQueue.map((track: any) => `${track.number}:${track.start_lba}`).join("|"),
    drive?.disc_id || "",
    drive?.tracks.length || 0,
    meta?.found ? 1 : 0,
    meta?.album || "",
    meta?.cover_url || "",
    state.currentIndex,
  ].join("|");
  if (key === _lastListKey) return;
  _lastListKey = key;

  if (!queue.length) {
    list.innerHTML = `<div class="lmp-empty">No CD tracks loaded</div>`;
    return;
  }

  list.innerHTML = queue.map((track: any, index: number) => {
    const isCurrent = index === state.currentIndex;
    const isHistory = index < state.currentIndex;
    const title = usingFiles ? String(track.title || "") : trackTitle(meta, track);
    const artist = usingFiles ? String(track.artist || "") : trackArtist(meta, track);
    const duration = Number(track.duration_ms) || 0;
    const coverUrl = usingFiles
      ? localArtUrl(String(track.cover_art_path || ""))
      : (meta?.cover_url || state.currentTrack?.cover_url || "");
    const canDrag = (usingFiles || usingTracks) && queue.length > 1 && !isCurrent;
    return `
      <div class="lmp-queue-card cdp-queue-card${isCurrent ? " lmp-current" : ""}${isHistory ? " lmp-history" : ""}" data-cdp-track="${index}"${canDrag ? ' draggable="true"' : ""}>
        <div class="lmp-cover lmp-cover-sm">
          ${coverUrl
            ? `<img class="lmp-cover-img" src="${esc(coverUrl)}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><i class="album-icon lmp-cover-icon" style="display:none;"></i>`
            : `<i class="album-icon lmp-cover-icon"></i>`}
          ${!isCurrent && !isHistory ? `<div class="lmp-cover-play"><i class="fas fa-play"></i></div>` : ""}
        </div>
        <div class="lmp-card-meta">
          <div class="lmp-card-title">${esc(title)}</div>
          <div class="lmp-card-artist-row">
            <span class="lmp-card-artist">${esc(artist)}</span>
            <span class="lmp-card-duration">${trackDuration({ duration_ms: duration })}</span>
          </div>
        </div>
      </div>`;
  }).join("");

  const queueKind = usingFiles ? "files" : usingTracks ? "tracks" : "disc";
  const scrollKey = `${queueKind}|${drive?.disc_id || ""}|${state.currentIndex}`;
  if (scrollKey !== _lastScrollKey && state.currentIndex >= 0) {
    _lastScrollKey = scrollKey;
    setTimeout(() => {
      const current = list.querySelector<HTMLElement>(".cdp-queue-card.lmp-current");
      const stickyCard = document.querySelector<HTMLElement>("#cd-player-panel .cdp-library-card");
      const container = document.getElementById("cd-player-panel");
      if (!current || !stickyCard || !container) return;
      // Align the current queue row's bottom edge with the sticky Now Playing
      // card's bottom edge so the row is completely hidden behind it.
      const currentBottom = current.getBoundingClientRect().bottom;
      const stickyBottom = stickyCard.getBoundingClientRect().bottom;
      const target = container.scrollTop + (currentBottom - stickyBottom);
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      container.scrollTo({ top: Math.max(0, Math.min(target, maxScroll)), behavior: "smooth" });
    }, 100);
  }
}

function showPanel(show: boolean): void {
  const panel = document.getElementById("cd-player-panel");
  if (!panel) return;
  if (show === _visible) return;
  _visible = show;
  if (show) {
    panel.style.display = "flex";
    panel.style.opacity = "0";
    requestAnimationFrame(() => {
      panel.style.transition = "opacity 0.2s ease";
      panel.style.opacity = "1";
    });
  } else {
    panel.style.transition = "opacity 0.2s ease";
    panel.style.opacity = "0";
    setTimeout(() => {
      if (!_visible) panel.style.display = "none";
    }, 200);
  }
}

function render(state: CdState): void {
  const panel = document.getElementById("cd-player-panel");
  if (!panel) return;
  showPanel(state.playerActive || state.fileQueueActive || state.trackQueueActive);

  const drive = state.activeDrive;
  const meta = currentMeta(state);
  const track = state.currentTrack;
  const album = track?.album || meta?.album || "Audio CD";
  const artist = track?.artist || meta?.artist || drive?.label || "";
  const cover = track?.cover_url || meta?.cover_url || "";

  const titleEl = panel.querySelector<HTMLElement>(".lmp-card-title");
  const artistEl = panel.querySelector<HTMLElement>(".lmp-card-artist");
  const albumEl = panel.querySelector<HTMLElement>(".lmp-card-album");
  const timeEl = panel.querySelector<HTMLElement>(".lmp-card-time");
  if (titleEl) titleEl.textContent = track?.title || album || "Audio CD";
  if (artistEl) artistEl.textContent = artist || "";
  if (albumEl) {
    albumEl.textContent = track?.album || meta?.album || "";
    albumEl.style.display = albumEl.textContent ? "" : "none";
  }
  if (timeEl) timeEl.textContent = fmt(state.positionMs || 0);

  const lyricsBtn = panel.querySelector<HTMLElement>("#cdp-lyrics-toggle");
  if (lyricsBtn) lyricsBtn.classList.toggle("active", isLyricsVisible());

  const img = panel.querySelector<HTMLImageElement>(".lmp-cover-img");
  const icon = panel.querySelector<HTMLElement>(".lmp-cover-icon");
  if (img && icon) {
    if (cover && cover !== _lastCover) {
      _lastCover = cover;
      img.src = cover;
      img.style.display = "";
      icon.style.display = "none";
      img.onerror = () => {
        img.style.display = "none";
        icon.style.display = "";
      };
    } else if (!cover) {
      _lastCover = "";
      img.style.display = "none";
      icon.style.display = "";
    }
  }

  renderQueue(state);
}

function bind(panel: HTMLElement): void {
  const queueList = document.getElementById("cdp-queue-list");
  const clearDrag = () => {
    document.querySelectorAll<HTMLElement>(".cdp-queue-card.drag-over, .cdp-queue-card.lmp-dragging")
      .forEach((el) => el.classList.remove("drag-over", "lmp-dragging"));
    panel.classList.remove("cd-queue-drop");
  };

  const externalDrag = (): { kind: string; items: any[] } | null => {
    const payload = (window as any).__ariaCdDrag;
    if (!payload || !Array.isArray(payload.items) || !payload.items.length) return null;
    return payload;
  };

  const dropExternal = (payload: { kind: string; items: any[] }): void => {
    (window as any).__ariaCdDrag = null;
    if (payload.kind === "data") addCdFilesToQueue(payload.items);
    else addCdTracksToQueue(payload.items);
  };

  panel.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest("#cdp-lyrics-toggle")) {
      setLyricsVisible(!isLyricsVisible());
      render(getCdState());
      return;
    }
    const cover = target.closest<HTMLElement>(".cdp-queue-card .lmp-cover-sm");
    if (!cover) return;
    const row = cover.closest<HTMLElement>("[data-cdp-track]");
    if (!row || row.classList.contains("lmp-current")) return;
    const index = Number(row.dataset.cdpTrack);
    if (getCdState().fileQueueActive) void playCdFile(index);
    else void playCdQueueIndex(index);
  });

  panel.addEventListener("dragstart", (event) => {
    const state = getCdState();
    if (!state.fileQueueActive && !state.trackQueueActive) return;
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>("[data-cdp-track]");
    if (!row || row.classList.contains("lmp-current")) return;
    _dragFrom = Number(row.dataset.cdpTrack);
    _dragTo = -1;
    _dragDropped = false;
    _dragLeftQueue = false;
    row.classList.add("lmp-dragging");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", "cd-queue-reorder");
    }
  });

  panel.addEventListener("dragenter", (event) => {
    if (!externalDrag()) return;
    event.preventDefault();
    panel.classList.add("cd-queue-drop");
  });

  panel.addEventListener("dragover", (event) => {
    if (externalDrag()) {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      panel.classList.add("cd-queue-drop");
      return;
    }
    if (_dragFrom < 0) return;
    _dragLeftQueue = !queueList || !queueList.contains(event.target as Node);
    const state = getCdState();
    if (!state.fileQueueActive && !state.trackQueueActive) return;
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>("[data-cdp-track]");
    if (!row) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    document.querySelectorAll<HTMLElement>(".cdp-queue-card.drag-over")
      .forEach((el) => el.classList.remove("drag-over"));
    row.classList.add("drag-over");
    _dragTo = Number(row.dataset.cdpTrack);
  });

  panel.addEventListener("dragleave", (event) => {
    if (!panel.contains(event.relatedTarget as Node)) {
      if (_dragFrom >= 0) _dragLeftQueue = true;
      panel.classList.remove("cd-queue-drop");
    }
  });

  panel.addEventListener("drop", (event) => {
    _dragDropped = true;
    const external = externalDrag();
    if (external) {
      event.preventDefault();
      clearDrag();
      dropExternal(external);
      return;
    }
    if (_dragFrom < 0) return;
    event.preventDefault();
    const from = _dragFrom;
    const to = _dragTo;
    const files = getCdState().fileQueueActive;
    clearDrag();
    _dragFrom = -1;
    _dragTo = -1;
    if (to < 0 || from === to) return;
    if (files) reorderCdFileQueue(from, to);
    else reorderCdTrackQueue(from, to);
  });

  panel.addEventListener("dragend", () => {
    const from = _dragFrom;
    const dropped = _dragDropped;
    const leftQueue = _dragLeftQueue;
    clearDrag();
    _dragFrom = -1;
    _dragTo = -1;
    _dragDropped = false;
    _dragLeftQueue = false;
    if (from < 0 || dropped || !leftQueue) return;
    const state = getCdState();
    if (state.fileQueueActive) removeCdFileQueueIndex(from);
    else if (state.trackQueueActive) removeCdTrackQueueIndex(from);
  });
}

export function mountCdPlayerPanel(): void {
  if (_mounted) return;
  const panel = document.getElementById("cd-player-panel");
  if (!panel) return;
  _mounted = true;
  panel.innerHTML = TEMPLATE;
  bind(panel);
  applyScrollbar(panel, null, 0, 'aria-scrollbar-main');
  _unsub = subscribeCd(render);
  if (bridge.isReady()) {
    _unwatch = watchCdBridge();
  } else {
    document.addEventListener("bridge-ready", () => {
      _unwatch = watchCdBridge();
      render(getCdState());
    }, { once: true });
  }
  render(getCdState());
}
