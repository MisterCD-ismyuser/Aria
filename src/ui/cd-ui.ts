// ── Discs page shell ──
//
// Phase 1: drive/media/TOC status, refresh, eject, and the Disc/Burn/Restore
// navigation. Playback, ripping, burning, and restore panels are added in
// later phases and can replace the placeholders below without touching the
// route/section shell.

import * as bridge from "../../bridge.js";
import * as config from "../../config.js";
import {
  applyCdFileCovers,
  subscribeCd,
  getCdState,
  type CdDrive,
  type CdMetadata,
  type CdState,
} from "../player/cd-store.js";
import { mountCdBurnWorkspace, setCdBurnMode, flushCdBurnQueue } from "./cd-burn-workspace.ts";
import { refreshCdRestore } from "./cd-restore-ui.ts";
import { hasPendingBurnIntents } from "./burn-queue.ts";
import { openCdMetadataModal } from "./cd-metadata-modal.ts";
import { openCdRipModal } from "./cd-rip-modal.ts";
import {
  browseCdDevice,
  ejectCd,
  lookupCd,
  playCd,
  playCdFileOnly,
  playCdFiles,
  playCdTrackOnly,
  refreshCd,
  selectCdDrive,
  watchCdBridge,
} from "../player/cd-actions.js";

type CdTab = "disc" | "burn" | "restore";

let _mounted = false;
let _tab: CdTab = "disc";
let _unsub: (() => void) | null = null;
let _unwatch: (() => void) | null = null;
let _readyHooked = false;
let _burnQueueHooked = false;
let _pollTimer: ReturnType<typeof setInterval> | null = null;
let _lastRenderKey = "";
let _dataScanKey = "";
let _dataScanLoading = false;
let _dataScan: any = null;
let _dataScanError = "";
let _dataScanErrorAt = 0;
let _dataScanEmptyRetries = 0;
let _dataScanRetryTimer: ReturnType<typeof setTimeout> | null = null;
let _dataScanUnwatch: (() => void) | null = null;
let _dataCoversUnwatch: (() => void) | null = null;
let _dataScanHooked = false;
let _selectionKind: "audio" | "data" | "" = "";
let _selectionKey = "";
let _selectedRows = new Set<number>();
let _selectionAnchor = -1;

const TEMPLATE = `
<div class="cd-page">
  <div class="cd-page-header">
    <div class="cd-page-heading">
      <div class="cd-page-title-row">
        <h2 class="cd-page-title">Disks</h2>
        <div id="cd-drive-bar"></div>
      </div>
      <p class="cd-page-subtitle">Play and rip CDs, burn audio CDs, and back up music or app data to DVD or Blu-ray.</p>
    </div>
  </div>
  <div class="cd-tabs" role="tablist" aria-label="Disk pages">
    <button class="cd-tab active" data-cd-tab="disc" role="tab">Play</button>
    <button class="cd-tab" data-cd-tab="burn" role="tab">Burn</button>
    <button class="cd-tab" data-cd-tab="restore" role="tab">Restore</button>
  </div>
  <div class="cd-panel" id="cd-panel-disc" role="tabpanel">
    <div id="cd-disc-body"></div>
  </div>
  <div class="cd-panel" id="cd-panel-burn" role="tabpanel" style="display:none">
    <div class="cd-tabs cd-burn-tabs" role="tablist" aria-label="Burn type">
      <button class="cd-tab active" data-cd-burn-tab="audio" role="tab">Audio CD</button>
      <button class="cd-tab" data-cd-burn-tab="music" role="tab">Music Backup</button>
    </div>
    <div id="cd-burn-workspace" class="cd-burn-workspace-host"></div>
  </div>
  <div class="cd-panel" id="cd-panel-restore" role="tabpanel" style="display:none">
    <div id="cd-restore-body"></div>
  </div>
</div>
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

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round((ms || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 10 || unit === 0 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

function actions(hasMedia: boolean, canPlay = false): string {
  const refresh = `<button class="btn" data-cd-action="refresh"><i class="fas fa-sync-alt"></i> Refresh</button>`;
  const eject = `<button class="btn" data-cd-action="eject" ${hasMedia ? "" : "disabled"}><i class="fas fa-eject"></i> Eject</button>`;
  if (!canPlay) {
    return `<div class="cd-disc-actions cd-disc-actions-simple">${refresh}${eject}</div>`;
  }
  return `
    <div class="cd-disc-actions cd-disc-actions-audio">
      <button class="btn btn-primary" data-cd-action="play"><i class="fas fa-play"></i> Play CD</button>
      <div class="cd-action-grid">
        <button class="btn" data-cd-action="edit-info"><i class="fas fa-pen-to-square"></i> Edit Info</button>
        ${refresh}
        <button class="btn" data-cd-action="rip"><i class="fas fa-download"></i> Rip CD</button>
        ${eject}
      </div>
    </div>`;
}

function emptyCard(iconClass: string, title: string, text: string, detail = "", cls = "", hasMedia = false): string {
  return `
    <div class="cd-disc-card ${cls}">
      <div class="cd-empty">
        <div class="cd-empty-icon"><i class="${iconClass}"></i></div>
        <div class="cd-empty-title">${esc(title)}</div>
        <div class="cd-empty-text">${esc(text)}</div>
        ${detail ? `<div class="cd-empty-detail">${esc(detail)}</div>` : ""}
        ${actions(hasMedia)}
      </div>
    </div>`;
}

function driveLabel(d: CdDrive): string {
  const label = d.label && d.label !== d.device ? d.label : "";
  return label ? `${label} (${d.device})` : d.device;
}

function renderDriveBar(state: CdState): void {
  const host = document.getElementById("cd-drive-bar");
  if (!host) return;
  const drives = state.drives;
  const browse = `<button type="button" class="cd-drive-browse" data-cd-action="browse-drive" title="Choose drive path"><i class="fas fa-folder-open"></i></button>`;

  if (drives.length > 1) {
    const options = drives.map((d) =>
      `<option value="${esc(d.device)}" ${d.device === state.selectedDevice ? "selected" : ""}>${esc(driveLabel(d))}</option>`
    ).join("");
    host.innerHTML = `
      <div class="cd-drive-picker">
        <select id="cd-drive-select" class="cd-drive-select" title="Choose optical drive">${options}</select>
        ${browse}
      </div>`;
    return;
  }

  const d = drives[0] || null;
  const label = d?.label && d.label !== d.device ? d.label : "";
  host.innerHTML = `
    <div class="cd-drive-picker">
      <span class="cd-drive-picker-name${d ? "" : " cd-muted"}">${esc(d ? (label || d.device) : "No drive detected")}</span>
      ${d && label ? `<span class="cd-drive-picker-device">${esc(d.device)}</span>` : ""}
      ${browse}
    </div>`;
}

function dataScanKey(drive: CdDrive): string {
  return `${drive.device}|${drive.disc_id}|${drive.media_size_bytes}`;
}

function clearDataScanRetry(): void {
  if (_dataScanRetryTimer) {
    clearTimeout(_dataScanRetryTimer);
    _dataScanRetryTimer = null;
  }
}

function scheduleDataScanRetry(key: string, emptyRetry = false): void {
  clearDataScanRetry();
  _dataScanRetryTimer = setTimeout(() => {
    _dataScanRetryTimer = null;
    if (_dataScanKey !== key) return;
    if (emptyRetry ? !_dataScan : !_dataScanError) return;
    const drive = getCdState().activeDrive;
    if (!drive || dataScanKey(drive) !== key) return;
    _dataScanErrorAt = 0;
    _dataScanError = "";
    if (emptyRetry) _dataScan = null;
    _lastRenderKey = "";
    render();
  }, 2000);
}

function applyDataScan(device: string, raw: any): void {
  const drive = getCdState().activeDrive;
  if (!drive || drive.device !== device) return;
  if (_dataScanKey !== dataScanKey(drive)) return;
  let result: any = {};
  try {
    result = typeof raw === "string" ? JSON.parse(raw || "{}") : raw;
  } catch (_) {
    result = {};
  }
  _dataScanLoading = false;
  if (result && result.ok) {
    _dataScan = result;
    _dataScanError = "";
    _dataScanErrorAt = 0;
    const count = Number(result.count) || (Array.isArray(result.files) ? result.files.length : 0);
    if (count === 0 && _dataScanEmptyRetries < 2) {
      _dataScanEmptyRetries += 1;
      scheduleDataScanRetry(dataScanKey(drive), true);
    } else {
      _dataScanEmptyRetries = 0;
      clearDataScanRetry();
    }
  } else {
    _dataScan = null;
    _dataScanError = String(result?.error || "Could not scan this disk.");
    _dataScanErrorAt = Date.now();
    scheduleDataScanRetry(dataScanKey(drive));
  }
  _lastRenderKey = "";
  render();
}

function applyDataCovers(device: string, raw: string): void {
  const drive = getCdState().activeDrive;
  if (!drive || drive.device !== device) return;
  if (_dataScanKey !== dataScanKey(drive)) return;
  let covers: any = {};
  try {
    covers = JSON.parse(raw || "{}");
  } catch (_) {
    return;
  }
  const files: any[] = _dataScan?.files || [];
  const byPath: Record<string, string> = {};
  for (const file of files) {
    const cover = String(covers?.[file.rel_path] || "");
    if (!cover) continue;
    file.cover_art_path = cover;
    byPath[String(file.path || "")] = cover;
  }
  if (Object.keys(byPath).length) {
    applyCdFileCovers(byPath);
    bridge.updateCdFileCovers(JSON.stringify(byPath));
  }
}

function hookDataScan(): void {
  if (_dataScanHooked) return;
  if (!bridge.isReady()) {
    document.addEventListener("bridge-ready", () => hookDataScan(), { once: true });
    return;
  }
  _dataScanHooked = true;
  _dataScanUnwatch = bridge.onCdDataScan((device: string, raw: string) => {
    applyDataScan(device, raw);
  });
  _dataCoversUnwatch = bridge.onCdDataCovers((device: string, raw: string) => {
    applyDataCovers(device, raw);
  });
}

function ensureDataScan(drive: CdDrive): void {
  const key = dataScanKey(drive);
  if (_dataScanLoading && _dataScanKey === key) return;
  if (_dataScanKey === key && _dataScan) return;
  if (_dataScanKey === key && _dataScanError && Date.now() - _dataScanErrorAt < 2000) return;
  _dataScanKey = key;
  _dataScanLoading = true;
  _dataScan = null;
  _dataScanError = "";
  _dataScanErrorAt = 0;
  Promise.resolve(bridge.scanCdData(drive.device)).then((started: any) => {
    if (_dataScanKey !== key || !_dataScanLoading) return;
    if (started === false) {
      _dataScanLoading = false;
      _dataScan = null;
      _dataScanError = "Could not start scanning this disk.";
      _dataScanErrorAt = Date.now();
      scheduleDataScanRetry(key);
      _lastRenderKey = "";
      render();
    }
  }).catch((err: any) => {
    if (_dataScanKey !== key) return;
    _dataScanLoading = false;
    _dataScan = null;
    _dataScanError = String(err?.message || err || "Could not scan this disk.");
    _dataScanErrorAt = Date.now();
    scheduleDataScanRetry(key);
    _lastRenderKey = "";
    render();
  });
}

function playDataFiles(files: any[], startIndex = 0): void {
  if (!files?.length) return;
  void playCdFiles(files, Math.max(0, startIndex));
}

function renderDataTrackTable(files: any[]): string {
  const rows = files.map((file, index) => `
    <tr data-cd-data-index="${index}" draggable="true" title="Double-click to play ${esc(file.title || file.name || "")}">
      <td class="cd-track-number">${index + 1}</td>
      <td class="cd-track-title">${esc(file.title || file.name || "")}</td>
      <td class="cd-track-artist-cell">${esc(file.artist || "")}</td>
      <td class="cd-track-artist-cell">${esc(file.album || "")}</td>
      <td class="cd-track-duration">${formatBytes(Number(file.size) || 0)}</td>
    </tr>`).join("");
  return `
    <table class="cd-track-table">
      <thead>
        <tr><th class="cd-track-number" data-col="num">#</th><th data-col="title">Title</th><th class="cd-track-artist-cell" data-col="artist">Artist</th><th class="cd-track-artist-cell" data-col="album">Album</th><th class="cd-track-duration" data-col="size">Size</th></tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function renderTrackTable(drive: CdDrive, meta: CdMetadata | null): string {
  if (!drive.tracks.length) {
    return `<div class="cd-track-note">Disk detected, but the track list could not be read.${drive.toc_error ? ` <span class="cd-muted">(${esc(drive.toc_error)})</span>` : ""}</div>`;
  }
  const rows = drive.tracks.map((t, index) => {
    const trackMeta = meta?.found ? meta.tracks[String(t.number)] : null;
    const title = trackMeta?.title || t.title || `Track ${t.number}`;
    const artist = trackMeta?.artist || meta?.artist || "";
    return `
    <tr data-cd-track-index="${index}" draggable="true" title="Double-click to play track ${t.number}">
      <td class="cd-track-number">${t.number}</td>
      <td class="cd-track-title">${esc(title)}</td>
      <td class="cd-track-artist-cell">${esc(artist)}</td>
      <td class="cd-track-duration">${formatDuration(t.duration_ms)}</td>
    </tr>`;
  }).join("");
  return `
    <table class="cd-track-table">
      <thead>
        <tr><th class="cd-track-number" data-col="num">#</th><th data-col="title">Title</th><th class="cd-track-artist-cell" data-col="artist">Artist</th><th class="cd-track-duration" data-col="duration">Duration</th></tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

let _discArtObserver: ResizeObserver | null = null;

function syncDiscArtSize(host: HTMLElement): void {
  const meta = host.querySelector<HTMLElement>(".cd-disc-meta");
  const art = host.querySelector<HTMLElement>(".cd-disc-art-plain");
  if (!meta || !art) return;

  const apply = () => {
    const height = meta.getBoundingClientRect().height;
    if (height <= 0) return;
    art.style.width = `${Math.ceil(height)}px`;
    art.style.height = `${Math.ceil(height)}px`;
  };

  apply();
  requestAnimationFrame(apply);
  if (_discArtObserver) _discArtObserver.disconnect();
  _discArtObserver = new ResizeObserver(apply);
  _discArtObserver.observe(meta);
  for (const child of Array.from(meta.children)) {
    _discArtObserver.observe(child);
  }
}

function renderDiscBody(state: CdState): void {
  const host = document.getElementById("cd-disc-body");
  if (!host) return;

  if (state.loading && !state.drives.length) {
    host.innerHTML = emptyCard("fas fa-circle-notch fa-spin", "Checking for drives", "Looking for optical drives and inserted media.");
    return;
  }
  if (state.error) {
    host.innerHTML = emptyCard("fas fa-triangle-exclamation", "Disk detection problem", state.error, "", "cd-card-error");
    return;
  }
  if (!state.drives.length) {
    host.innerHTML = emptyCard("cd-icon", "No optical drive found", "Connect a USB optical drive or install an internal CD/DVD/Blu-ray drive, then press Refresh.", "Playback and ripping need a drive; burning also needs a blank CD-R/RW.");
    return;
  }

  const drive = state.activeDrive || state.drives[0];
  if (drive.error) {
    host.innerHTML = emptyCard("fas fa-triangle-exclamation", "Cannot read this drive", drive.error, `${drive.label || ""} ${drive.device}`.trim(), "cd-card-error");
    return;
  }
  if (!drive.has_media) {
    host.innerHTML = emptyCard("cd-icon", "No disk in the drive", `Insert a CD, DVD, or Blu-ray into ${drive.label || drive.device}, then press Refresh.`, "Audio CDs appear here with their track list.");
    return;
  }

  const kind = drive.media_kind;
  if (kind !== "data" && (_dataScanKey || _dataScan || _dataScanError || _dataScanLoading)) {
    _dataScanKey = "";
    _dataScanLoading = false;
    _dataScan = null;
    _dataScanError = "";
    _dataScanErrorAt = 0;
    _dataScanEmptyRetries = 0;
    clearDataScanRetry();
  }
  if (kind === "audio" || kind === "mixed") {
    const count = drive.track_count || drive.tracks.length;
    const total = drive.total_duration_ms;
    const size = formatBytes(drive.media_size_bytes);
    const meta =
      state.metadata && state.metadata.disc_id === drive.disc_id
        ? state.metadata
        : null;
    const album =
      meta?.found && meta.album
        ? meta.album
        : kind === "mixed"
          ? "Mixed-mode disk"
          : "Audio CD";
    const artist = meta?.found ? meta.artist : "";
    const year = meta?.found ? meta.year : "";
    const cover = meta?.found ? meta.cover_url : "";
    let metaStatus = "";
    if (state.metadataLoading) {
      metaStatus = `<div class="cd-meta-status"><i class="fas fa-circle-notch fa-spin"></i> Looking up album details…</div>`;
    } else if (meta && !meta.found && meta.error) {
      metaStatus = `<div class="cd-meta-status cd-meta-warn">${esc(meta.error)}</div>`;
    } else if (meta && !meta.found) {
      metaStatus = `<div class="cd-meta-status">No MusicBrainz match — showing track numbers.</div>`;
    }
    host.innerHTML = `
      <div class="cd-disc-card cd-disc-header-card">
        <div class="cd-disc-hero">
          <div class="cd-disc-art cd-disc-art-album${cover ? "" : " cd-disc-art-plain"}">
            ${cover
              ? `<img class="cd-disc-cover" src="${esc(cover)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'">`
              : `<i class="album-icon"></i>`}
          </div>
          <div class="cd-disc-meta">
            <h3>${esc(album)}</h3>
            <div class="cd-disc-facts">
              ${artist ? `<span class="cd-disc-artist">${esc(artist)}</span>` : ""}
              ${year ? `<span>${esc(year)}</span>` : ""}
            </div>
            <div class="cd-disc-facts cd-disc-stats">
              <span>${count} track${count === 1 ? "" : "s"}</span>
              ${total ? `<span>${formatDuration(total)}</span>` : ""}
              ${size ? `<span>${size}</span>` : ""}
            </div>
            <p class="cd-disc-hint">Double-click a track to add it to the play queue.</p>
            ${metaStatus}
            ${meta && !meta.found && meta.error ? `<button class="btn cd-meta-retry" data-cd-action="lookup"><i class="fas fa-globe"></i> Look up again</button>` : ""}
          </div>
          ${actions(true, true)}
        </div>
      </div>
      <div class="cd-track-card">${renderTrackTable(drive, meta)}</div>`;
    syncDiscArtSize(host);
    return;
  }

  if (kind === "data") {
    ensureDataScan(drive);
    if (_dataScanLoading) {
      host.innerHTML = emptyCard("fas fa-circle-notch fa-spin", "Scanning data disk", "Looking for playable audio files…", drive.label || drive.device, "", true);
      return;
    }
    const files: any[] = _dataScan?.files || [];
    if (files.length) {
      const title = drive.label || "Audio Files";
      const size = formatBytes(Number(drive.media_size_bytes) || 0);
      host.innerHTML = `
        <div class="cd-disc-card cd-disc-header-card">
          <div class="cd-disc-hero">
            <div class="cd-disc-art cd-disc-art-plain"><i class="cd-icon"></i></div>
            <div class="cd-disc-meta">
              <h3>${esc(title)}</h3>
              <div class="cd-disc-facts">
                <span>Audio data disk</span>
                ${size ? `<span>${size}</span>` : ""}
              </div>
              <div class="cd-disc-facts cd-disc-stats">
                <span>${files.length} audio file${files.length === 1 ? "" : "s"}</span>
              </div>
              <p class="cd-disc-hint">Double-click a track to play it, or use Play All.</p>
            </div>
            <div class="cd-disc-actions cd-disc-actions-simple">
              <button class="btn btn-primary" data-cd-action="play-data-all"><i class="fas fa-play"></i> Play All</button>
              <button class="btn" data-cd-action="refresh"><i class="fas fa-sync-alt"></i> Refresh</button>
              <button class="btn" data-cd-action="eject"><i class="fas fa-eject"></i> Eject</button>
            </div>
          </div>
        </div>
        <div class="cd-track-card">${renderDataTrackTable(files)}</div>`;
      return;
    }
    host.innerHTML = `
      <div class="cd-disc-card">
        <div class="cd-disc-hero">
          <div class="cd-disc-art"><i class="fas fa-database"></i></div>
          <div class="cd-disc-meta">
            <h3>Data disk</h3>
            <div class="cd-disc-facts">
              <span>${esc(drive.label || drive.device)}</span>
              ${drive.media_size_bytes ? `<span>${formatBytes(drive.media_size_bytes)}</span>` : ""}
            </div>
            <p class="cd-disc-hint">${_dataScanError ? esc(_dataScanError) : "This disk contains data. Use Restore to browse an Aria backup disk."}</p>
          </div>
          ${actions(true)}
        </div>
      </div>`;
    return;
  }

  host.innerHTML = emptyCard("fas fa-circle-question", "Disk detected", "The drive has media, but its type could not be identified.", `${drive.label || ""} ${drive.device}`.trim(), "", true);
}

function render(): void {
  const state = getCdState();
  const drive = state.activeDrive;
  const meta = state.metadata;
  const key = [
    state.drives.length,
    state.selectedDevice,
    drive?.device || "",
    drive?.has_media ? 1 : 0,
    drive?.media_kind || "",
    drive?.disc_id || "",
    drive?.track_count || 0,
    drive?.error || "",
    state.loading ? 1 : 0,
    state.error || "",
    state.metadataLoading ? 1 : 0,
    _dataScanLoading ? 1 : 0,
    _dataScanError || "",
    meta?.disc_id || "",
    meta?.found ? 1 : 0,
    meta?.album || "",
    meta?.artist || "",
    meta?.year || "",
    meta?.cover_url || "",
    meta?.error || "",
  ].join("|");
  if (key === _lastRenderKey) return;
  _lastRenderKey = key;
  const nextSelectionKey = selectionKey(state);
  if (nextSelectionKey !== _selectionKey) {
    _selectionKey = nextSelectionKey;
    _selectedRows.clear();
    _selectionAnchor = -1;
    _selectionKind = "";
  }
  renderDriveBar(state);
  renderDiscBody(state);
  applyCdSelection();
  mountCdColumnResize();
}

function maybeLookup(state: CdState): void {
  const drive = state.activeDrive;
  if (!drive || !drive.disc_id) return;
  if (drive.media_kind !== "audio" && drive.media_kind !== "mixed") return;
  if (state.metadata?.disc_id === drive.disc_id) return;
  if (state.metadataLoading) return;
  lookupCd(drive.disc_id, drive.device);
}

function onStateChange(state: CdState): void {
  render();
  maybeLookup(state);
}

function startPolling(): void {
  if (_pollTimer) return;
  _pollTimer = setInterval(() => {
    if (_tab !== "disc") return;
    if (getCdState().playerActive) return;
    const section = document.getElementById("section-discs");
    if (!section || section.style.display === "none") return;
    if (document.visibilityState === "hidden") return;
    refreshCd(true);
  }, 3000);
}

function setTab(tab: CdTab): void {
  _tab = tab;
  document.querySelectorAll<HTMLElement>("[data-cd-tab]").forEach((el) => {
    el.classList.toggle("active", el.dataset.cdTab === tab);
  });
  document.querySelectorAll<HTMLElement>(".cd-panel").forEach((el) => {
    el.style.display = el.id === `cd-panel-${tab}` ? "" : "none";
  });
  syncDiscsWorkspace();
  if (tab === "disc") refreshCd();
  if (tab === "burn") setBurnTab("audio");
  if (tab === "restore") refreshCdRestore();
}

function setBurnTab(tab: string): void {
  document.querySelectorAll<HTMLElement>("[data-cd-burn-tab]").forEach((el) => {
    el.classList.toggle("active", el.dataset.cdBurnTab === tab);
  });
  mountCdBurnWorkspace();
  setCdBurnMode(tab === "audio" ? "audio" : "music");
  syncDiscsWorkspace();
}

function syncDiscsWorkspace(): void {
  const onDiscs = window.location.hash.includes("/discs");
  console.log("[aria-player][BurnWorkspace] syncDiscs", { onDiscs, tab: _tab });
  const burn = onDiscs && _tab === "burn";
  document.querySelector<HTMLElement>(".cd-page")?.classList.toggle("cd-page-burn", burn);
  document.getElementById("section-discs")?.classList.toggle("discs-burn-section", burn);
  const panel = document.getElementById("burn-panel");
  if (panel) panel.style.display = burn ? "flex" : "none";
}

function hookBurnQueue(): void {
  if (_burnQueueHooked) return;
  _burnQueueHooked = true;
  window.addEventListener("aria:burn-queue", () => {
    setTab("burn");
    flushCdBurnQueue();
  });
}

function applyPendingBurnQueue(): void {
  if (!hasPendingBurnIntents()) return;
  setTab("burn");
  flushCdBurnQueue();
}

function selectionKey(state: CdState): string {
  const drive = state.activeDrive;
  return drive
    ? `${drive.device}|${drive.disc_id || drive.label || ""}|${drive.media_size_bytes || 0}|${drive.media_kind}`
    : "";
}

function applyCdSelection(): void {
  const rows = document.querySelectorAll<HTMLElement>("#cd-disc-body .cd-track-table tbody tr");
  for (const row of Array.from(rows)) {
    let index: number | null = null;
    if (_selectionKind === "data" && row.dataset.cdDataIndex != null) {
      index = Number(row.dataset.cdDataIndex);
    } else if (_selectionKind === "audio" && row.dataset.cdTrackIndex != null) {
      index = Number(row.dataset.cdTrackIndex);
    }
    row.classList.toggle("cd-row-selected", index != null && _selectedRows.has(index));
  }
}

function handleCdRowClick(row: HTMLElement, kind: "audio" | "data", index: number, event: Event): void {
  const mouse = event as MouseEvent;
  const multi = mouse.ctrlKey || mouse.metaKey;
  const range = mouse.shiftKey;
  if (_selectionKind !== kind) {
    _selectedRows.clear();
    _selectionAnchor = -1;
    _selectionKind = kind;
  }
  if (multi) {
    if (_selectedRows.has(index)) _selectedRows.delete(index);
    else _selectedRows.add(index);
    _selectionAnchor = index;
  } else if (range && _selectionAnchor >= 0) {
    const start = Math.min(_selectionAnchor, index);
    const end = Math.max(_selectionAnchor, index);
    _selectedRows = new Set<number>();
    for (let i = start; i <= end; i += 1) _selectedRows.add(i);
  } else {
    _selectedRows = new Set<number>([index]);
    _selectionAnchor = index;
  }
  applyCdSelection();
}

function setCdColWidth(el: HTMLElement, width: number): void {
  el.style.width = `${width}px`;
  el.style.minWidth = `${width}px`;
}

function applySavedCdColumnWidths(table: HTMLTableElement): void {
  const widths = config.get("cd_col_widths", {}) || {};
  const ths = Array.from(table.querySelectorAll<HTMLTableCellElement>("thead th"));
  const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>("tbody tr"));
  ths.forEach((th, index) => {
    const key = th.dataset.col;
    const width = Number(widths[key]);
    if (!key || !Number.isFinite(width) || width <= 0) return;
    setCdColWidth(th, width);
    for (const row of rows) {
      const td = row.children[index] as HTMLElement | undefined;
      if (td) setCdColWidth(td, width);
    }
  });
}

function mountCdColumnResize(): void {
  const table = document.querySelector<HTMLTableElement>("#cd-disc-body .cd-track-table");
  if (!table) return;
  applySavedCdColumnWidths(table);
  const ths = Array.from(table.querySelectorAll<HTMLTableCellElement>("thead th"));
  const widths = config.get("cd_col_widths", {}) || {};
  ths.forEach((th, index) => {
    if (index >= ths.length - 1) return;
    if (th.querySelector(".th-resize-handle")) return;
    const nextTh = ths[index + 1];
    const key = th.dataset.col || `col${index}`;
    const nextKey = nextTh.dataset.col || `col${index + 1}`;
    const handle = document.createElement("div");
    handle.className = "th-resize-handle";
    th.appendChild(handle);

    let startX = 0;
    let startWidth = 0;
    let nextStartWidth = 0;
    let dragging = false;
    let bodyCells: Array<HTMLElement | null> = [];
    let nextBodyCells: Array<HTMLElement | null> = [];

    const onMove = (event: MouseEvent) => {
      if (!dragging) return;
      const delta = event.clientX - startX;
      const newWidth = Math.max(30, startWidth + delta);
      const nextWidth = Math.max(30, nextStartWidth - delta);
      setCdColWidth(th, newWidth);
      setCdColWidth(nextTh, nextWidth);
      for (const cell of bodyCells) if (cell) setCdColWidth(cell, newWidth);
      for (const cell of nextBodyCells) if (cell) setCdColWidth(cell, nextWidth);
      widths[key] = newWidth;
      widths[nextKey] = nextWidth;
    };

    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      handle.classList.remove("active");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      config.set("cd_col_widths", widths);
    };

    handle.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      startX = event.clientX;
      startWidth = th.offsetWidth;
      nextStartWidth = nextTh.offsetWidth;
      dragging = true;
      handle.classList.add("active");
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>("tbody tr"));
      bodyCells = rows.map((row) => (row.children[index] as HTMLElement | undefined) || null);
      nextBodyCells = rows.map((row) => (row.children[index + 1] as HTMLElement | undefined) || null);
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
  });
}

function onDoubleClick(event: Event): void {
  const target = event.target as HTMLElement;
  const dataRow = target.closest<HTMLElement>("[data-cd-data-index]");
  if (dataRow?.dataset.cdDataIndex != null) {
    const files: any[] = _dataScan?.files || [];
    const file = files[Number(dataRow.dataset.cdDataIndex)];
    if (file) void playCdFileOnly(file, _dataScan?.mount_point || "");
    return;
  }
  const trackRow = target.closest<HTMLElement>("[data-cd-track-index]");
  if (trackRow?.dataset.cdTrackIndex != null) {
    void playCdTrackOnly(Number(trackRow.dataset.cdTrackIndex));
  }
}

function onTableDragStart(event: DragEvent): void {
  const target = event.target as HTMLElement;
  const dataRow = target.closest<HTMLElement>("[data-cd-data-index]");
  const trackRow = target.closest<HTMLElement>("[data-cd-track-index]");
  let kind: "data" | "audio";
  let source: any[];
  let index: number;
  if (dataRow?.dataset.cdDataIndex != null) {
    kind = "data";
    source = _dataScan?.files || [];
    index = Number(dataRow.dataset.cdDataIndex);
  } else if (trackRow?.dataset.cdTrackIndex != null) {
    kind = "audio";
    source = getCdState().activeDrive?.tracks || [];
    index = Number(trackRow.dataset.cdTrackIndex);
  } else {
    return;
  }
  if (!Array.isArray(source) || !source[index]) return;
  const useSelection = _selectionKind === kind && _selectedRows.has(index);
  const indices = useSelection
    ? Array.from(_selectedRows).filter((i) => i >= 0 && i < source.length).sort((a, b) => a - b)
    : [index];
  const items = indices.map((i) => source[i]).filter(Boolean);
  if (!items.length) return;
  (window as any).__ariaCdDrag = { kind, items };
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "copy";
    event.dataTransfer.setData(
      kind === "data" ? "application/x-aria-cd-files" : "application/x-aria-cd-tracks",
      JSON.stringify(items),
    );
    event.dataTransfer.setData("text/plain", "aria-cd-queue");
  }
}

function onTableDragEnd(): void {
  (window as any).__ariaCdDrag = null;
}

function onClick(event: Event): void {
  const target = event.target as HTMLElement;
  const burnTab = target.closest<HTMLElement>("[data-cd-burn-tab]");
  if (burnTab?.dataset.cdBurnTab) {
    setBurnTab(burnTab.dataset.cdBurnTab);
    return;
  }
  const tabBtn = target.closest<HTMLElement>("[data-cd-tab]");
  if (tabBtn?.dataset.cdTab) {
    setTab(tabBtn.dataset.cdTab as CdTab);
    return;
  }
  const dataRow = target.closest<HTMLElement>("[data-cd-data-index]");
  if (dataRow?.dataset.cdDataIndex != null) {
    handleCdRowClick(dataRow, "data", Number(dataRow.dataset.cdDataIndex), event);
    return;
  }
  const trackRow = target.closest<HTMLElement>("[data-cd-track-index]");
  if (trackRow?.dataset.cdTrackIndex != null) {
    handleCdRowClick(trackRow, "audio", Number(trackRow.dataset.cdTrackIndex), event);
    return;
  }
  const actionBtn = target.closest<HTMLElement>("[data-cd-action]");
  if (!actionBtn) return;
  if (actionBtn.dataset.cdAction === "play-data-all") {
    playDataFiles(_dataScan?.files || [], 0);
    return;
  }
  if (actionBtn.dataset.cdAction === "refresh") {
    _dataScanKey = "";
    _dataScanLoading = false;
    _dataScan = null;
    _dataScanError = "";
    _dataScanErrorAt = 0;
    _dataScanEmptyRetries = 0;
    clearDataScanRetry();
    _lastRenderKey = "";
    refreshCd();
    const drive = getCdState().activeDrive;
    if (drive?.disc_id) lookupCd(drive.disc_id, drive.device, true);
  }
  if (actionBtn.dataset.cdAction === "eject") {
    _dataScanKey = "";
    _dataScanLoading = false;
    _dataScan = null;
    _dataScanError = "";
    _dataScanErrorAt = 0;
    _dataScanEmptyRetries = 0;
    clearDataScanRetry();
    _lastRenderKey = "";
    ejectCd();
  }
  if (actionBtn.dataset.cdAction === "play") void playCd(0);
  if (actionBtn.dataset.cdAction === "edit-info") openCdMetadataModal();
  if (actionBtn.dataset.cdAction === "rip") openCdRipModal();
  if (actionBtn.dataset.cdAction === "browse-drive") void browseCdDevice();
  if (actionBtn.dataset.cdAction === "lookup") {
    const drive = getCdState().activeDrive;
    if (drive?.disc_id) lookupCd(drive.disc_id, drive.device);
  }
}

function onChange(event: Event): void {
  const target = event.target as HTMLSelectElement;
  if (target?.id === "cd-drive-select") selectCdDrive(target.value);
}

function hookReady(): void {
  if (_readyHooked || bridge.isReady()) return;
  _readyHooked = true;
  document.addEventListener("bridge-ready", () => {
    _unwatch = watchCdBridge();
    refreshCd();
  }, { once: true });
}

export function mountDiscs(): void {
  const section = document.getElementById("section-discs");
  if (!section) return;

  if (_mounted) {
    hookDataScan();
    render();
    refreshCd();
    hookBurnQueue();
    if (hasPendingBurnIntents()) applyPendingBurnQueue();
    else syncDiscsWorkspace();
    return;
  }
  _mounted = true;
  section.innerHTML = TEMPLATE;
  section.addEventListener("click", onClick);
  section.addEventListener("dblclick", onDoubleClick);
  section.addEventListener("dragstart", onTableDragStart);
  section.addEventListener("dragend", onTableDragEnd);
  section.addEventListener("change", onChange as EventListener);
  hookDataScan();
  _unsub = subscribeCd(onStateChange);
  startPolling();
  window.addEventListener("hashchange", syncDiscsWorkspace);

  if (bridge.isReady()) {
    _unwatch = watchCdBridge();
  } else {
    hookReady();
  }
  render();
  refreshCd();
  hookBurnQueue();
  if (hasPendingBurnIntents()) applyPendingBurnQueue();
  else syncDiscsWorkspace();
}
