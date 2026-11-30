// ── Contained Burn workspace ──
//
// Library browser + right-side builder shared by Audio CD and Music Backup.

import * as bridge from "../../bridge.js";
import * as config from "../../config.js";
import { applyScrollbar } from "./scrollbar.js";
import { selectCdDrive } from "../player/cd-actions.js";
import {
  loadBurnLibrary,
  mountBurnBrowser,
  type BurnLibrary,
} from "./cd-burn-browser.ts";
import { primaryArtistKey } from "./artist-names.ts";
import { takePendingBurnIntents, type BurnQueueIntent } from "./burn-queue.ts";

type Mode = "audio" | "music";

let _mounted = false;
let _mode: Mode = "audio";
let _data: BurnLibrary | null = null;
let _browser: ReturnType<typeof mountBurnBrowser> | null = null;
let _audioOrder: any[] = [];
let _editingAudioIndex: number | null = null;
let _backupSelection: any[] = [];
let _running = false;
let _writing = false;
let _device = "";
let _media: any = {};
let _estimateTimer: ReturnType<typeof setTimeout> | null = null;
let _estimateSeq = 0;
let _refreshMode: (() => void) | null = null;
let _defaultStagingDir = "";
let _defaultExportDir = "";
let _lastMediaProfileKey = "";
let _mediaProfileManual = false;
let _applyBurnIntent: ((intent: BurnQueueIntent) => void) | null = null;

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c] as string));
}

function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

function fmtBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes; let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function totalMs(): number {
  return _audioOrder.reduce((sum, song) => sum + (Number(song.duration_ms) || 0), 0);
}

function hasSong(id: number): boolean {
  return _audioOrder.some((song) => Number(song.id) === id);
}

function backupKey(item: any): string {
  if (item.type === "song") return `song:${item.id}`;
  if (item.type === "album") return `album:${item.artist || ""}:${item.album || ""}`;
  if (item.type === "artist") return `artist:${item.artist || ""}`;
  if (item.type === "playlist") return `playlist:${item.id}`;
  return JSON.stringify(item);
}

export function flushCdBurnQueue(): void {
  if (!_applyBurnIntent) return;
  for (const intent of takePendingBurnIntents()) _applyBurnIntent(intent);
}


export function mountCdBurnWorkspace(): void {
  const host = document.getElementById("cd-burn-workspace");
  if (!host || _mounted) return;
  _mounted = true;
  console.log('[aria-player][BurnWorkspace] mount');
  host.innerHTML = `
    <div class="cd-burn-workspace">
      <div id="cd-burn-browser-host" class="cd-burn-browser-host">
        <div class="cd-backup-empty" style="padding:40px;">Loading library…</div>
      </div>
      <aside class="cd-burn-builder" id="cd-burn-builder">
        <div class="cd-burn-builder-head">
          <div>
            <h3 id="cd-burn-list-title">Burn List</h3>
            <p id="cd-burn-list-subtitle">Drag tracks or groups here.</p>
          </div>
          <div class="cd-burn-builder-actions">
            <button class="btn" id="cd-burn-add-all" style="display:none;" title="Replace selection with the full library">Add All</button>
            <button class="btn" id="cd-burn-clear">Clear</button>
          </div>
        </div>
        <div id="cd-burn-list" class="cd-burn-list"></div>
        <div id="cd-burn-summary" class="cd-burn-summary">No tracks selected.</div>
        <div class="cd-burn-settings">
          <div class="cd-burn-field"><span>Drive</span><select id="cd-burn-drive" class="cd-backup-select"></select></div>
          <div class="cd-burn-field"><span>Speed</span><select id="cd-burn-speed" class="cd-backup-select"><option value="auto">Auto</option><option value="2">2x</option><option value="4">4x</option><option value="8">8x</option><option value="16">16x</option><option value="24">24x</option><option value="48">48x</option></select></div>
          <div class="cd-burn-checks">
            <label class="cd-backup-check"><input type="checkbox" id="cd-burn-verify" checked> Verify</label>
            <label class="cd-backup-check"><input type="checkbox" id="cd-burn-eject" checked> Eject</label>
          </div>
          <div id="cd-burn-media" class="cd-burn-media">Checking drive…</div>
          <div id="cd-burn-audio-settings">
            <div class="cd-burn-field"><span>Disk Title</span><input id="cd-burn-title" type="text" value="Aria Audio CD"></div>
            <div class="cd-burn-field"><span>Disk Artist</span><input id="cd-burn-artist" type="text" placeholder="Various Artists"></div>
            <div class="cd-burn-field"><span>Format</span><select id="cd-burn-format" class="cd-backup-select"><option value="audio">Audio CD</option><option value="mp3">MP3 CD</option></select></div>
            <div id="cd-burn-overburn-wrap" class="cd-burn-checks">
              <label class="cd-backup-check"><input type="checkbox" id="cd-burn-overburn"> Allow overburn</label>
            </div>
            <div id="cd-burn-mp3-settings" style="display:none;">
              <div class="cd-burn-field"><span>Bitrate</span><select id="cd-burn-bitrate" class="cd-backup-select"><option value="128">128 kbps</option><option value="192" selected>192 kbps</option><option value="256">256 kbps</option><option value="320">320 kbps</option></select></div>
              <div class="cd-burn-field"><span>Layout</span><select id="cd-burn-layout" class="cd-backup-select"><option value="flat">Flat files</option><option value="folders">Artist / Album folders</option></select></div>
            <div class="cd-burn-field"><span>Encoding cores</span><select id="cd-burn-workers" class="cd-backup-select"><option value="1">1</option></select></div>
            </div>
          </div>
          <div id="cd-burn-music-settings" style="display:none;">
            <div class="cd-burn-field"><span>Media</span><select id="cd-burn-media-select" class="cd-backup-select"><option value="dvd_plus_r">DVD+R (4.7 GB)</option><option value="dvd_plus_r_dl">DVD+R DL (8.5 GB)</option><option value="bd_r" selected>BD-R (25 GB)</option><option value="bd_r_dl">BD-R DL (50 GB)</option><option value="m_disc_dvd">M-DISC DVD (4.7 GB)</option><option value="m_disc_bd">M-DISC BD (25 GB)</option><option value="m_disc_bd_dl">M-DISC BD DL (50 GB)</option><option value="m_disc_bd_xl">M-DISC BD XL (100 GB)</option></select></div>
            <div id="cd-burn-mdisc-warning" class="cd-burn-mdisc-warning" style="display:none;">Requires an M-DISC-compatible drive; compatibility cannot be detected.</div>
            <div class="cd-burn-checks" style="flex-wrap:wrap;">
              <label class="cd-backup-check"><input type="checkbox" id="cd-burn-cover" checked> Cover Art</label>
              <label class="cd-backup-check"><input type="checkbox" id="cd-burn-lyrics" checked> Lyrics</label>
              <label class="cd-backup-check"><input type="checkbox" id="cd-burn-split" checked> Split volumes</label>
              <label class="cd-backup-check"><input type="checkbox" id="cd-burn-append-disc" checked> Append disc number</label>
              <label class="cd-backup-check"><input type="checkbox" id="cd-burn-export"> Create ISO only</label>
            </div>
            <div class="cd-burn-field"><span>Disk Name</span><input id="cd-burn-label" type="text" value="Aria Library Backup"></div>
            <div id="cd-burn-folder-wrap" class="cd-burn-field">
              <div class="cd-burn-field-label-row">
                <span id="cd-burn-folder-label">Temp Staging Folder</span>
                <button class="icon-btn" id="cd-burn-folder-browse" title="Choose folder"><i class="fas fa-folder-open"></i></button>
              </div>
              <input id="cd-burn-folder" type="text" placeholder="Temporary staging — choose a folder to keep ISOs">
            </div>
          </div>
        </div>
        <div class="cd-backup-progress"><div class="cd-backup-progress-head"><span id="cd-burn-status">Ready</span><span id="cd-burn-percent"></span></div><div class="cd-backup-progress-track"><div id="cd-burn-progress-fill"></div></div></div>
        <div class="cd-burn-actions">
          <button class="btn" id="cd-burn-cancel" disabled>Cancel</button>
          <button class="btn" id="cd-burn-continue" style="display:none;">Continue</button>
          <button class="btn btn-primary" id="cd-burn-primary"><i class="fas fa-fire"></i> Burn</button>
        </div>
        <details class="cd-burn-log-wrap">
          <summary><span>Log</span><span id="cd-burn-log-latest" class="cd-burn-log-latest"></span></summary>
          <div id="cd-burn-log" class="cd-backup-log"></div>
        </details>
      </aside>
    </div>`;

  const browserHost = document.getElementById("cd-burn-browser-host")!;
  const burnPanel = document.getElementById("burn-panel");
  const builder = host.querySelector<HTMLElement>(".cd-burn-builder");
  if (burnPanel && builder) burnPanel.appendChild(builder);
  const listEl = document.getElementById("cd-burn-list")!;
  const summaryEl = document.getElementById("cd-burn-summary")!;
  const logEl = document.getElementById("cd-burn-log")!;
  const latestLogEl = document.getElementById("cd-burn-log-latest");
  applyScrollbar(listEl, null, 0, 'aria-scrollbar-main');
  applyScrollbar(logEl, null, 0, 'aria-scrollbar-main');
  const builderEl = document.getElementById("cd-burn-builder");
  if (builderEl) applyScrollbar(builderEl, null, 0, 'aria-scrollbar-main');

  const driveSelect = document.getElementById("cd-burn-drive") as HTMLSelectElement;
  const speedSelect = document.getElementById("cd-burn-speed") as HTMLSelectElement;
  const verifyInput = document.getElementById("cd-burn-verify") as HTMLInputElement;
  const ejectInput = document.getElementById("cd-burn-eject") as HTMLInputElement;
  const formatSelect = document.getElementById("cd-burn-format") as HTMLSelectElement;
  const overburnInput = document.getElementById("cd-burn-overburn") as HTMLInputElement;
  const overburnWrap = document.getElementById("cd-burn-overburn-wrap") as HTMLElement;
  const bitrateSelect = document.getElementById("cd-burn-bitrate") as HTMLSelectElement;
  const layoutSelect = document.getElementById("cd-burn-layout") as HTMLSelectElement;
  const workersSelect = document.getElementById("cd-burn-workers") as HTMLSelectElement;
  const titleInput = document.getElementById("cd-burn-title") as HTMLInputElement;
  const artistInput = document.getElementById("cd-burn-artist") as HTMLInputElement;
  const coverInput = document.getElementById("cd-burn-cover") as HTMLInputElement;
  const lyricsInput = document.getElementById("cd-burn-lyrics") as HTMLInputElement;
  const splitInput = document.getElementById("cd-burn-split") as HTMLInputElement;
  const appendDiscInput = document.getElementById("cd-burn-append-disc") as HTMLInputElement;
  const exportInput = document.getElementById("cd-burn-export") as HTMLInputElement;
  const mediaSelect = document.getElementById("cd-burn-media-select") as HTMLSelectElement;
  const mdiscWarning = document.getElementById("cd-burn-mdisc-warning") as HTMLElement;
  const labelInput = document.getElementById("cd-burn-label") as HTMLInputElement;
  const folderInput = document.getElementById("cd-burn-folder") as HTMLInputElement;
  const folderBrowse = document.getElementById("cd-burn-folder-browse") as HTMLButtonElement;
  const folderWrap = document.getElementById("cd-burn-folder-wrap") as HTMLElement;
  const folderLabel = document.getElementById("cd-burn-folder-label")!;
  const audioSettings = document.getElementById("cd-burn-audio-settings") as HTMLElement;
  const musicSettings = document.getElementById("cd-burn-music-settings") as HTMLElement;
  const mp3Settings = document.getElementById("cd-burn-mp3-settings") as HTMLElement;
  const listTitle = document.getElementById("cd-burn-list-title")!;
  const addAllBtn = document.getElementById("cd-burn-add-all") as HTMLButtonElement;
  const listSubtitle = document.getElementById("cd-burn-list-subtitle")!;
  const mediaEl = document.getElementById("cd-burn-media")!;
  const statusEl = document.getElementById("cd-burn-status")!;
  const percentEl = document.getElementById("cd-burn-percent")!;
  const fillEl = document.getElementById("cd-burn-progress-fill")!;
  const primaryBtn = document.getElementById("cd-burn-primary") as HTMLButtonElement;
  const cancelBtn = document.getElementById("cd-burn-cancel") as HTMLButtonElement;
  const continueBtn = document.getElementById("cd-burn-continue") as HTMLButtonElement;

  const setStatus = (text: string): void => { statusEl.textContent = text; };
  const log = (line: string): void => {
    const row = document.createElement("div");
    row.textContent = line;
    logEl.appendChild(row);
    while (logEl.childElementCount > 300) logEl.firstElementChild?.remove();
    logEl.scrollTop = logEl.scrollHeight;
    if (latestLogEl) {
      latestLogEl.textContent = line;
      latestLogEl.title = line;
    }
  };

  const currentItems = (): any[] => _mode === "audio" ? _audioOrder : _backupSelection;

  const mediaWritable = (): boolean => {
    if (!_media || _media.ok === false) return false;
    if (_mode === "audio" && _media.is_cd === false) return false;
    if (_mode === "music" && /^CD/i.test(String(_media.media || ""))) return false;
    return _media.blank === true || _media.rewritable === true || _media.writable === true;
  };

  const detectedMediaProfile = (): string => {
    const name = String(_media?.media || "").toUpperCase();
    const capacity = Number(_media?.capacity_bytes) || 0;
    if (!name || name.startsWith("CD")) return "";
    const isMdisc = name.includes("M-DISC") || name.includes("MDISC");
    if (name.includes("BD") || name.includes("BLU")) {
      if (isMdisc) {
        if (capacity > 80_000_000_000) return "m_disc_bd_xl";
        return (name.includes("DL") || capacity > 30_000_000_000) ? "m_disc_bd_dl" : "m_disc_bd";
      }
      return (name.includes("DL") || capacity > 30_000_000_000) ? "bd_r_dl" : "bd_r";
    }
    if (name.includes("DVD")) {
      if (isMdisc) return "m_disc_dvd";
      return (name.includes("DL") || capacity > 5_000_000_000) ? "dvd_plus_r_dl" : "dvd_plus_r";
    }
    return "";
  };

  const showMedia = (): void => {
    if (!_media || _media.ok === false) {
      mediaEl.textContent = _media?.error || "Could not read drive.";
      return;
    }
    if (_mode === "music" && /^CD/i.test(String(_media.media || ""))) {
      mediaEl.textContent = "CD media is not supported for Music Backup";
      return;
    }
    if (!mediaWritable()) {
      mediaEl.textContent = "Non writable disk inserted";
      return;
    }
    if (_media.blank) {
      mediaEl.textContent = `Blank ${_media.media || "disk"}${_media.capacity_text ? ` · ${_media.capacity_text}` : ""}${_media.is_extended ? " (extended capacity)" : ""}`;
    } else {
      mediaEl.textContent = `${_media.media || "Disk"} is rewritable — will erase before burning`;
    }
  };

  const updatePrimary = (): void => {
    const audio = _mode === "audio";
    const items = currentItems();
    listTitle.textContent = audio ? "Burn List" : "Backup Selection";
    listSubtitle.textContent = audio
      ? "Drag tracks or groups here."
      : "Drag songs, albums, artists, or playlists here.";
    addAllBtn.style.display = audio ? "none" : "";
    audioSettings.style.display = audio ? "" : "none";
    musicSettings.style.display = audio ? "none" : "";
    const mp3 = audio && formatSelect.value === "mp3";
    mp3Settings.style.display = mp3 ? "" : "none";
    overburnWrap.style.display = audio && !mp3 ? "" : "none";
    folderWrap.style.display = audio ? "none" : "";
    mdiscWarning.style.display = String(mediaSelect.value || "").startsWith("m_disc") ? "" : "none";
    folderLabel.textContent = exportInput.checked ? "Export Folder" : "Temp Staging Folder";
    folderInput.placeholder = exportInput.checked
      ? "Choose export folder (default ~/Aria Backups)"
      : "Temporary staging — choose a folder to keep ISOs";

    if (audio) {
      primaryBtn.innerHTML = mp3
        ? `<i class="fas fa-fire"></i> Burn MP3 CD`
        : `<i class="fas fa-fire"></i> Burn Audio CD`;
    } else {
      primaryBtn.innerHTML = exportInput.checked
        ? `<i class="fas fa-box-archive"></i> Create ISO`
        : `<i class="fas fa-fire"></i> Burn to Disk`;
    }
    const mediaReady = mediaWritable();
    const needMedia = audio || !exportInput.checked;
    primaryBtn.disabled = _running || !items.length || (needMedia && (!_device || !mediaReady));
    cancelBtn.disabled = !_running || _writing;
    primaryBtn.title = "";
    updateSummary();
  };

  const updateSummary = (): void => {
    const audio = _mode === "audio";
    if (audio) {
      const total = totalMs();
      const mp3 = formatSelect.value === "mp3";
      const parts = [`${_audioOrder.length} track${_audioOrder.length === 1 ? "" : "s"}`, fmtDuration(total)];
      let over = false;
      const overburnAllowed = overburnInput.checked;
      if (mp3) {
        const bitrate = Number(bitrateSelect.value) || 192;
        const size = Math.round(total / 1000 * bitrate * 1000 / 8 * 1.03) + 1024 * 1024;
        const cap = Number(_media.capacity_bytes) || Math.round((Number(_media.capacity_seconds) || 0) * 150 * 1024);
        over = cap > 0 && size > cap;
        parts.push(`~${fmtBytes(size)}`);
        if (cap) parts.push(`of ${fmtBytes(cap)}`);
      } else {
        const capMs = Math.round((Number(_media.capacity_seconds) || 0) * 1000);
        over = capMs > 0 && total > capMs;
        if (capMs) parts.push(`of ${fmtDuration(capMs)}`);
      }
      const overNote = over
        ? (!mp3 && overburnAllowed ? " — overburn required" : " — exceeds disc capacity")
        : "";
      summaryEl.textContent = _audioOrder.length
        ? `Total: ${parts.join(" · ")}${overNote}`
        : "No tracks selected.";
      if (over && !mp3 && !overburnAllowed) primaryBtn.disabled = true;
    } else if (!_backupSelection.length) {
      summaryEl.textContent = "No items selected.";
    } else {
      scheduleEstimate();
    }
  };

  const scheduleEstimate = (): void => {
    if (_estimateTimer) clearTimeout(_estimateTimer);
    _estimateTimer = setTimeout(() => {
      _estimateTimer = null;
      const seq = ++_estimateSeq;
      const items = _backupSelection;
      if (!items.length) { summaryEl.textContent = "No items selected."; return; }
      summaryEl.textContent = "Estimating…";
      try {
        const raw = bridge.estimateCdBackup(JSON.stringify(items), JSON.stringify(musicOptions()));
        const apply = (json: any) => {
          if (seq !== _estimateSeq) return;
          let data: any = {};
          try { data = typeof json === "string" ? JSON.parse(json || "{}") : json; } catch (_) {}
          if (!data || data.ok === false) { summaryEl.textContent = "Could not estimate."; return; }
          const count = Number(data.songs) || 0;
          const discs = Number(data.discs) || 0;
          const split = splitInput.checked;
          const over = !split && Number(data.bytes) > Number(data.capacity);
          summaryEl.textContent = `Estimated: ${discs} disc${discs === 1 ? "" : "s"} · ${count.toLocaleString()} song${count === 1 ? "" : "s"} · ${fmtBytes(Number(data.bytes) || 0)}${over ? " — exceeds one disc" : ""}`;
          const needMedia = !exportInput.checked;
          primaryBtn.disabled = _running || !items.length || over
            || (needMedia && (!_device || !mediaWritable()));
        };
        if (raw && typeof (raw as any).then === "function") (raw as Promise<any>).then(apply).catch(() => {});
        else apply(raw);
      } catch (_) { summaryEl.textContent = "Could not estimate."; }
    }, 250);
  };

  const renderList = (): void => {
    const items = currentItems();
    if (!items.length) {
      listEl.innerHTML = `<div class="cd-backup-empty">Nothing added yet.</div>`;
      updatePrimary();
      return;
    }
    if (_mode === "audio") {
      listEl.innerHTML = _audioOrder.map((song, index) => {
        if (_editingAudioIndex === index) {
          return `
        <div class="cd-burn-list-row cd-burn-list-edit" data-audio-index="${index}">
          <span class="cd-burn-list-index">${index + 1}</span>
          <span class="cd-burn-list-text">
            <input class="cd-burn-edit-title" value="${esc(song.title || "")}" placeholder="Track Title">
            <small><input class="cd-burn-edit-artist" value="${esc(song.artist || "")}" placeholder="Artist"></small>
          </span>
          <span class="cd-burn-list-duration">${fmtDuration(song.duration_ms)}</span>
          <button class="icon-btn" data-save-audio="${index}" title="Save"><i class="fas fa-check"></i></button>
          <button class="icon-btn" data-cancel-audio="${index}" title="Cancel"><i class="fas fa-times"></i></button>
        </div>`;
        }
        return `
        <div class="cd-burn-list-row" draggable="true" data-audio-index="${index}">
          <span class="cd-burn-list-index">${index + 1}</span>
          <span class="cd-burn-list-text">${esc(song.title || "Unknown")}<small>${esc(song.artist || "")}</small></span>
          <span class="cd-burn-list-duration">${fmtDuration(song.duration_ms)}</span>
          <button class="icon-btn" data-edit-audio="${index}" title="Edit tags"><i class="fas fa-pen"></i></button>
          <button class="icon-btn" data-remove-audio="${index}" title="Remove"><i class="fas fa-times"></i></button>
        </div>`;
      }).join("");
    } else {
      listEl.innerHTML = _backupSelection.map((item, index) => `
        <div class="cd-burn-list-row" data-backup-index="${index}">
          <span class="cd-burn-list-icon"><i class="${item.type === "song" ? "fas fa-music" : item.type === "artist" ? "fas fa-user" : item.type === "playlist" ? "fas fa-list" : item.type === "library" ? "fas fa-database" : "cd-icon"}"></i></span>
          <span class="cd-burn-list-text">${esc(item.label || "")}<small>${esc(item.type)}${item.artist && item.type !== "artist" ? ` — ${esc(item.artist)}` : ""}</small></span>
          <button class="icon-btn" data-remove-backup="${index}" title="Remove"><i class="fas fa-times"></i></button>
        </div>`).join("");
    }
    updatePrimary();
  };

  const addSongs = (songs: any[]): void => {
    let changed = false;
    for (const song of songs) {
      if (!song || hasSong(Number(song.id))) continue;
      _audioOrder.push({ ...song });
      changed = true;
    }
    if (changed) renderList();
  };

  const resolveAlbumSongs = (payload: any): any[] => {
    const album = String(payload.album || "").toLowerCase();
    const artistKey = primaryArtistKey(payload.artist || "");
    return (_data?.songs || [])
      .filter((song) => String(song.album || "").toLowerCase() === album
        && (!artistKey || primaryArtistKey(song.artist) === artistKey))
      .sort((a, b) => (Number(a.track_num) || 0) - (Number(b.track_num) || 0)
        || String(a.title || "").localeCompare(String(b.title || "")));
  };

  const resolveArtistSongs = (payload: any): any[] => {
    const artistKey = primaryArtistKey(payload.artist || "");
    return (_data?.songs || []).filter((song) => primaryArtistKey(song.artist) === artistKey);
  };

  const handleDrop = async (payload: any): Promise<void> => {
    if (!payload || !payload.kind) return;
    if (_mode === "audio") {
      if (payload.kind === "song") addSongs([payload.song]);
      else if (payload.kind === "album") addSongs(resolveAlbumSongs(payload));
      else if (payload.kind === "artist") addSongs(resolveArtistSongs(payload));
      else if (payload.kind === "playlist") {
        try {
          const raw = bridge.getPlaylistSongs(Number(payload.id) || 0);
          const json = (raw && typeof raw.then === "function") ? await raw : raw;
          addSongs(JSON.parse(json || "[]"));
        } catch (_) {}
      }
      return;
    }
    const item = payload.kind === "song"
      ? {
        type: "song", id: Number(payload.song?.id) || 0,
        label: String(payload.song?.title || "Unknown"),
        artist: String(payload.song?.artist || ""),
        album: String(payload.song?.album || ""),
      }
      : payload.kind === "album"
        ? { type: "album", album: payload.album || "", artist: payload.artist || "", label: payload.album || "Album" }
        : payload.kind === "artist"
          ? { type: "artist", artist: payload.artist || "", label: payload.artist || "Artist" }
          : payload.kind === "playlist"
            ? { type: "playlist", id: Number(payload.id) || 0, label: payload.name || "Playlist" }
            : null;
    if (!item) return;
    const key = backupKey(item);
    if (_backupSelection.some((existing) => backupKey(existing) === key)) return;
    _backupSelection.push(item);
    renderList();
  };

  listEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const removeAudio = target.closest<HTMLElement>("[data-remove-audio]");
    if (removeAudio?.dataset.removeAudio != null) {
      _audioOrder.splice(Number(removeAudio.dataset.removeAudio), 1);
      _editingAudioIndex = null;
      renderList();
      return;
    }
    const editAudio = target.closest<HTMLElement>("[data-edit-audio]");
    if (editAudio?.dataset.editAudio != null) {
      _editingAudioIndex = Number(editAudio.dataset.editAudio);
      renderList();
      requestAnimationFrame(() => {
        const title = listEl.querySelector<HTMLInputElement>(".cd-burn-edit-title");
        title?.focus();
        title?.select();
      });
      return;
    }
    const saveAudio = target.closest<HTMLElement>("[data-save-audio]");
    if (saveAudio?.dataset.saveAudio != null) {
      const index = Number(saveAudio.dataset.saveAudio);
      const row = saveAudio.closest<HTMLElement>(".cd-burn-list-edit");
      const titleInput = row?.querySelector<HTMLInputElement>(".cd-burn-edit-title");
      const artistInput = row?.querySelector<HTMLInputElement>(".cd-burn-edit-artist");
      const song = _audioOrder[index];
      if (song) {
        _audioOrder[index] = {
          ...song,
          title: titleInput?.value.trim() || song.title || "Unknown",
          artist: artistInput?.value.trim() || song.artist || "",
        };
      }
      _editingAudioIndex = null;
      renderList();
      return;
    }
    const cancelAudio = target.closest<HTMLElement>("[data-cancel-audio]");
    if (cancelAudio?.dataset.cancelAudio != null) {
      _editingAudioIndex = null;
      renderList();
      return;
    }
    const removeBackup = target.closest<HTMLElement>("[data-remove-backup]");
    if (removeBackup?.dataset.removeBackup != null) {
      _backupSelection.splice(Number(removeBackup.dataset.removeBackup), 1);
      renderList();
    }
  });
  listEl.addEventListener("dragstart", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-audio-index]");
    if (!row?.dataset.audioIndex) return;
    (window as any).__lastBurnReorder = Number(row.dataset.audioIndex);
    event.dataTransfer?.setData("text/plain", "reorder");
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  });
  listEl.addEventListener("dragend", () => { (window as any).__lastBurnReorder = null; });
  listEl.addEventListener("dragover", (event) => {
    event.preventDefault();
    listEl.classList.add("drag-over");
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = event.dataTransfer.effectAllowed === "move" ? "move" : "copy";
    }
  });
  listEl.addEventListener("dragleave", () => listEl.classList.remove("drag-over"));
  listEl.addEventListener("drop", async (event) => {
    event.preventDefault();
    listEl.classList.remove("drag-over");
    const reorder = (window as any).__lastBurnReorder;
    if (_mode === "audio" && reorder != null) {
      const target = (event.target as HTMLElement).closest<HTMLElement>("[data-audio-index]");
      const to = Number(target?.dataset.audioIndex);
      if (!Number.isNaN(to) && to !== reorder) {
        const [moved] = _audioOrder.splice(reorder, 1);
        _audioOrder.splice(to, 0, moved);
        renderList();
      }
      (window as any).__lastBurnReorder = null;
      return;
    }
    const payload = (() => {
      const raw = (window as any).__lastBurnDrag
        || event.dataTransfer?.getData("application/aria-burn")
        || event.dataTransfer?.getData("text/plain")
        || "";
      try { return JSON.parse(raw || "{}"); } catch (_) { return {}; }
    })();
    (window as any).__lastBurnDrag = null;
    await handleDrop(payload);
  });

  const clearList = (): void => {
    if (_mode === "audio") _audioOrder = [];
    else _backupSelection = [];
    _editingAudioIndex = null;
    renderList();
  };
  document.getElementById("cd-burn-clear")?.addEventListener("click", clearList);
  addAllBtn.addEventListener("click", () => {
    if (_mode !== "music") return;
    _backupSelection = [{ type: "library", label: "Full Library" }];
    renderList();
  });

  const loadDrives = async (): Promise<void> => {
    console.log('[aria-player][BurnWorkspace] loadDrives');
    let status: any = {};
    try {
      const raw = bridge.getCdStatus("");
      const json = (raw && typeof raw.then === "function") ? await raw : raw;
      status = JSON.parse(json || "{}");
    } catch (_) {}
    const drives = Array.isArray(status.drives) ? status.drives : [];
    driveSelect.innerHTML = drives.length
      ? drives.map((d: any) => `<option value="${esc(d.device)}" ${d.device === status.selected ? "selected" : ""}>${esc(d.label || d.device)} (${esc(d.device)})</option>`).join("")
      : `<option value="">No optical drives found</option>`;
    _device = String(status.selected || driveSelect.value || "");
    console.log('[aria-player][BurnWorkspace] drives', { count: drives.length, device: _device });
    if (_device) driveSelect.value = _device;
    selectCdDrive(_device);
    loadMedia();
  };

  const loadMedia = (): void => {
    _media = {};
    console.log('[aria-player][BurnWorkspace] loadMedia', { mode: _mode, device: _device });
    mediaEl.textContent = "Checking drive…";
    if (!_device) {
      _media = { ok: false, error: "No optical drive selected." };
      showMedia();
      updatePrimary();
      return;
    }
    const kind = _mode === "audio" ? "audio" : "burn";
    if (kind === "audio") bridge.probeCdAudioMedia(_device);
    else bridge.probeCdBurnMedia(_device);
    updatePrimary();
  };

  const musicOptions = (): any => {
    const folder = folderInput.value.trim();
    const customStaging = !!folder && folder !== _defaultStagingDir;
    return {
      media: mediaSelect.value || "bd_r",
      label: labelInput.value.trim() || "Aria Library Backup",
      output_dir: exportInput.checked || customStaging ? folder : "",
      artwork: coverInput.checked,
      lyrics: lyricsInput.checked,
      split: splitInput.checked,
      keep_images: exportInput.checked || customStaging,
      device: _device,
      speed: speedSelect.value,
      verify: verifyInput.checked,
      eject: ejectInput.checked,
    };
  };

  const setRunning = (on: boolean, label = "Cancel"): void => {
    _running = on;
    cancelBtn.textContent = on ? label : "Cancel";
    (burnPanel || host).querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button").forEach((el) => {
      if (el !== cancelBtn && el !== continueBtn) (el as HTMLButtonElement).disabled = on;
    });
    cancelBtn.disabled = !on || _writing;
    if (on) updatePrimary();
  };

  const startPrimary = async (): Promise<void> => {
    if (_mode === "audio") {
      if (!_audioOrder.length) { setStatus("Add tracks first."); return; }
      if (!_device) { setStatus("No optical drive selected."); return; }
      setRunning(true, "Cancel Burn");
      updatePrimary();
      setStatus("Starting…");
      logEl.innerHTML = "";
      if (latestLogEl) {
        latestLogEl.textContent = "";
        latestLogEl.removeAttribute("title");
      }
      fillEl.style.width = "0%";
      try {
        const ok = await Promise.resolve(bridge.startCdAudioBurn(JSON.stringify({
          device: _device,
          tracks: _audioOrder.map((song) => ({
            id: song.id, title: song.title, artist: song.artist,
            album: song.album, album_artist: song.album_artist,
            track_num: song.track_num, disc_num: song.disc_num,
            genre: song.genre, year: song.year,
            bpm: song.bpm, key_signature: song.key_signature,
            cover_art_path: song.cover_art_path,
            duration_ms: song.duration_ms, file_path: song.file_path,
          })),
          speed: speedSelect.value,
          verify: verifyInput.checked,
          eject: ejectInput.checked,
          title: titleInput.value.trim(),
          artist: artistInput.value.trim(),
          mode: formatSelect.value,
          bitrate: Number(bitrateSelect.value) || 192,
          layout: layoutSelect.value,
          workers: Math.max(1, Number(workersSelect.value) || 1),
          overburn: overburnInput.checked,
        })));
        if (!ok) { setRunning(false); setStatus("Could not start the burn."); }
      } catch (e: any) {
        setRunning(false);
        setStatus(String(e?.message || "Could not start the burn."));
      }
      return;
    }
    if (!_backupSelection.length) { setStatus("Select something to back up first."); return; }
    const exportOnly = exportInput.checked;
    if (!exportOnly && (!_device || !mediaWritable())) { setStatus("Non writable disk inserted"); return; }
    setRunning(true, exportOnly ? "Cancel Export" : "Cancel Burn");
    updatePrimary();
    setStatus("Starting…");
    logEl.innerHTML = "";
    if (latestLogEl) {
      latestLogEl.textContent = "";
      latestLogEl.removeAttribute("title");
    }
    fillEl.style.width = "0%";
    try {
      const options = musicOptions();
      console.log("[aria-player][BurnWorkspace] backup start", {
        items: _backupSelection.length, exportOnly, device: _device,
        media: options.media, output_dir: options.output_dir,
        split: options.split, keep_images: options.keep_images,
      });
      const ok = exportOnly
        ? await Promise.resolve(bridge.startCdBackup(JSON.stringify(_backupSelection), JSON.stringify(options)))
        : await Promise.resolve(bridge.startCdBackupBurn(JSON.stringify(_backupSelection), JSON.stringify(options)));
      console.log("[aria-player][BurnWorkspace] backup start result", ok);
      if (!ok) { setRunning(false); setStatus("Could not start the operation."); }
    } catch (e: any) {
      setRunning(false);
      setStatus(String(e?.message || "Could not start the operation."));
    }
  };
  primaryBtn.addEventListener("click", startPrimary);

  cancelBtn.addEventListener("click", () => {
    if (_writing) return;
    if (_mode === "audio") bridge.cancelCdAudioBurn();
    else if (exportInput.checked) bridge.cancelCdBackup("backup");
    else bridge.cancelCdBurn();
    setStatus("Cancelling…");
    cancelBtn.disabled = true;
  });
  continueBtn.addEventListener("click", () => {
    bridge.continueCdBurn();
    continueBtn.style.display = "none";
    setStatus("Continuing…");
  });

  driveSelect.addEventListener("change", () => {
    _device = driveSelect.value;
    selectCdDrive(_device);
    loadMedia();
  });
  formatSelect.addEventListener("change", updatePrimary);
  overburnInput.addEventListener("change", updateSummary);
  const syncLabelLimit = (): void => {
    const max = appendDiscInput.checked ? 29 : 32;
    labelInput.maxLength = max;
    if (labelInput.value.length > max) labelInput.value = labelInput.value.slice(0, max);
  };

  const syncFolderDefault = (): void => {
    const value = folderInput.value.trim();
    if (exportInput.checked) {
      if (!value || value === _defaultStagingDir) folderInput.value = _defaultExportDir;
    } else if (!value || value === _defaultExportDir) {
      folderInput.value = _defaultStagingDir;
    }
  };
  exportInput.addEventListener("change", () => {
    syncFolderDefault();
    updatePrimary();
  });
  folderBrowse.addEventListener("click", () => {
    Promise.resolve(bridge.pickFolder()).then((picked: any) => {
      const path = String(picked || "").trim();
      if (path) {
        folderInput.value = path;
        updatePrimary();
      }
    }).catch(() => {});
  });
  [bitrateSelect, layoutSelect, splitInput, appendDiscInput, coverInput, lyricsInput, mediaSelect].forEach((el) => {
    el.addEventListener("change", () => { if (_mode === "music") scheduleEstimate(); else updateSummary(); });
  });
  mediaSelect.addEventListener("change", () => {
    _mediaProfileManual = true;
    mdiscWarning.style.display = String(mediaSelect.value || "").startsWith("m_disc") ? "" : "none";
  });
  speedSelect.addEventListener("change", () => config.set("cd_burn_speed", speedSelect.value));
  verifyInput.addEventListener("change", () => config.set("cd_burn_verify", verifyInput.checked));
  ejectInput.addEventListener("change", () => config.set("cd_burn_eject", ejectInput.checked));
  coverInput.addEventListener("change", () => config.set("cd_backup_include_artwork", coverInput.checked));
  lyricsInput.addEventListener("change", () => config.set("cd_backup_include_lyrics", lyricsInput.checked));
  splitInput.addEventListener("change", () => config.set("cd_backup_split", splitInput.checked));
  appendDiscInput.addEventListener("change", () => {
    config.set("cd_backup_append_disc", appendDiscInput.checked);
    syncLabelLimit();
  });
  layoutSelect.addEventListener("change", () => {
    config.set("cd_mp3_layout", layoutSelect.value === "folders" ? "folders" : "flat");
  });
  workersSelect.addEventListener("change", () => {
    config.set("cd_mp3_workers", Math.max(1, Number(workersSelect.value) || 1));
  });

  const wireCdSignals = (): void => {
  console.log("[aria-player][BurnWorkspace] wireCdSignals ready", bridge.isReady());
  bridge.onCdMediaInfo((kind: string, device: string, json: string) => {
    const expected = _mode === "audio" ? "audio" : "burn";
    if (kind !== expected || device !== _device) return;
    try { _media = JSON.parse(json || "{}"); } catch (_) { _media = {}; }
    _media.blank = _media.blank === true || _media.is_blank === true;
    _media.is_blank = _media.blank;
    _media.rewritable = _media.rewritable === true;
    _media.writable = _media.writable === true || _media.blank === true || _media.rewritable === true;
    const mediaKey = `${device}|${_media.media || ""}|${_media.capacity_bytes || 0}|${_media.blank ? 1 : 0}|${_media.rewritable ? 1 : 0}`;
    if (mediaKey !== _lastMediaProfileKey) {
      _lastMediaProfileKey = mediaKey;
      _mediaProfileManual = false;
    }
    const detectedText = `${_media.media || "unknown"}${_media.capacity_bytes ? ` · ${fmtBytes(Number(_media.capacity_bytes))}` : ""}`;
    mediaSelect.title = `Detected: ${detectedText}`;
    if (_mode === "music" && !_mediaProfileManual && mediaWritable()) {
      const profile = detectedMediaProfile();
      if (profile) mediaSelect.value = profile;
    }
    console.log('[aria-player][BurnWorkspace] media-info', { kind, device, media: _media?.media, blank: _media?.blank, is_cd: _media?.is_cd });
    showMedia();
    updatePrimary();
  });

  const onJobProgress = (job: string, json: string): void => {
    let data: any = {};
    try { data = JSON.parse(json || "{}"); } catch (_) {}
    const pct = Number(data.percent) || 0;
    console.log("[aria-player][BurnWorkspace] cd progress", { job, phase: data.phase, percent: pct, volume: data.volume, total: data.total });
    fillEl.style.width = `${Math.min(100, pct)}%`;
    percentEl.textContent = pct ? `${pct}%` : "";
    if (job === "audio-burn") {
      if (data.phase === "prepare") {
        setStatus(formatSelect.value === "mp3" ? "Preparing MP3 files…" : "Preparing tracks…");
      } else if (data.phase === "image") {
        setStatus("Building MP3 CD filesystem…");
      } else if (data.phase === "blank") {
        setStatus("Erasing rewritable disc…");
      } else if (data.phase === "write" || data.phase === "burn") {
        _writing = true;
        cancelBtn.disabled = true;
        setStatus("Burning disc… (cannot cancel safely)");
      } else if (data.phase === "verify") {
        _writing = false;
        cancelBtn.disabled = false;
        setStatus("Verifying disc…");
      }
    } else if (job === "backup") {
      if (data.volume) setStatus(`${data.phase === "hash" ? "Preparing" : "Creating"} volume ${data.volume}/${data.total}…`);
    } else if (job === "burn") {
      if (data.phase === "insert_disc") {
        _writing = false;
        cancelBtn.disabled = false;
        continueBtn.style.display = "";
        setStatus(`Insert disc ${data.volume || 1} of ${data.total || 1}, then continue.`);
      } else if (data.phase === "verify") {
        _writing = false;
        cancelBtn.disabled = false;
        setStatus("Verifying disc…");
      } else if (data.phase === "blank") {
        setStatus("Erasing rewritable disc…");
      } else if (data.phase === "burn") {
        _writing = true;
        cancelBtn.disabled = true;
        setStatus("Burning disc… (cannot cancel safely)");
      } else if (data.volume) {
        setStatus(`Creating volume ${data.volume}/${data.total}…`);
      }
    }
  };
  bridge.onCdProgress(onJobProgress);
  bridge.onCdLog((job: string, line: string) => {
    if ((_mode === "audio" && job === "audio-burn")
      || (_mode === "music" && (job === "backup" || job === "burn"))) {
      console.log("[aria-player][BurnWorkspace] cd log", job, line);
      log(line);
    }
  });
  bridge.onCdDone((job: string, json: string) => {
    if (_mode === "audio" && job !== "audio-burn") return;
    if (_mode === "music" && job !== "backup" && job !== "burn") return;
    _writing = false;
    setRunning(false);
    continueBtn.style.display = "none";
    let data: any = {};
    try { data = JSON.parse(json || "{}"); } catch (_) {}
    console.log("[aria-player][BurnWorkspace] cd done", job, data);
    if (data.cancelled) setStatus("Cancelled.");
    else if (data.ok === false) setStatus(data.error || "Operation failed.");
    else if (job === "audio-burn") {
      const kind = data.format === "mp3" ? "MP3" : "audio";
      setStatus(`Burned ${data.tracks || 0} ${kind} track${data.tracks === 1 ? "" : "s"}${data.verified ? " and verified" : ""}.`);
    } else if (job === "backup") {
      const count = data.images?.length || 0;
      setStatus(count ? `Created ${count} ISO image${count === 1 ? "" : "s"}.` : "Backup failed.");
    } else {
      setStatus(`Burned ${data.burned || 0} of ${data.volumes || 0} disc${data.volumes === 1 ? "" : "s"}.`);
    }
    if (data.ok) fillEl.style.width = "100%";
    updatePrimary();
    loadMedia();
  });
  bridge.onCdError((job: string, message: string) => {
    if (_mode === "audio" && job !== "audio-burn") return;
    if (_mode === "music" && job !== "backup" && job !== "burn") return;
    _writing = false;
    setRunning(false);
    continueBtn.style.display = "none";
    console.log("[aria-player][BurnWorkspace] cd error", job, message);
    setStatus(message || "Operation failed.");
    updatePrimary();
  });
  };
  if (bridge.isReady()) wireCdSignals();
  else {
    console.log("[aria-player][BurnWorkspace] waiting for bridge-ready before wiring CD signals");
    document.addEventListener("bridge-ready", wireCdSignals, { once: true });
  }

  _refreshMode = () => {
    renderList();
    loadMedia();
  };

  updatePrimary();

  const initialise = async (): Promise<void> => {
    console.log('[aria-player][BurnWorkspace] initialise start');
    speedSelect.value = String(config.get("cd_burn_speed", "auto") || "auto");
    try {
      const rawDirs = await Promise.resolve(bridge.getCdBurnDirs());
      const dirs = typeof rawDirs === "string" ? JSON.parse(rawDirs || "{}") : rawDirs;
      _defaultStagingDir = String(dirs?.staging || "").trim();
      _defaultExportDir = String(dirs?.export || "").trim();
    } catch (_) {
      _defaultStagingDir = "";
      _defaultExportDir = "";
    }
    folderInput.value = _defaultStagingDir;
    const savedLayout = String(config.get("cd_mp3_layout", "flat") || "flat");
    layoutSelect.value = savedLayout === "folders" ? "folders" : "flat";
    let cores = 1;
    try {
      const reported = await Promise.resolve(bridge.getCpuCount());
      cores = Math.max(1, Number(reported) || 0);
    } catch (_) {
      cores = 1;
    }
    if (cores <= 1) cores = Math.max(1, Number(navigator.hardwareConcurrency) || 1);
    workersSelect.innerHTML = Array.from({ length: cores }, (_, i) =>
      `<option value="${i + 1}">${i + 1}</option>`).join("");
    workersSelect.value = String(Math.max(1, Math.min(cores,
      Number(config.get("cd_mp3_workers", 1)) || 1)));
    appendDiscInput.checked = config.get("cd_backup_append_disc", true) !== false;
    coverInput.checked = config.get("cd_backup_include_artwork", true) !== false;
    lyricsInput.checked = config.get("cd_backup_include_lyrics", true) !== false;
    splitInput.checked = config.get("cd_backup_split", true) !== false;
    syncLabelLimit();
    verifyInput.checked = config.get("cd_burn_verify", true) !== false;
    ejectInput.checked = config.get("cd_burn_eject", true) !== false;
    _data = await loadBurnLibrary();
    _browser = mountBurnBrowser(browserHost, _data);
    _applyBurnIntent = (intent) => {
      if (intent.kind === "songs") addSongs(intent.songs || []);
      else if (intent.kind === "artist") addSongs(resolveArtistSongs({ artist: intent.artist }));
      else if (intent.kind === "album") addSongs(resolveAlbumSongs({ album: intent.album, artist: intent.artist }));
    };
    flushCdBurnQueue();
    renderList();
    await loadDrives();
    console.log('[aria-player][BurnWorkspace] initialise end');
  };
  void initialise();
}

export function setCdBurnMode(mode: Mode): void {
  console.log('[aria-player][BurnWorkspace] setMode', mode);
  _editingAudioIndex = null;
  _mode = mode;
  const host = document.getElementById("cd-burn-workspace");
  if (!host) return;
  const audioSettings = document.getElementById("cd-burn-audio-settings");
  const musicSettings = document.getElementById("cd-burn-music-settings");
  const listTitle = document.getElementById("cd-burn-list-title");
  if (listTitle) listTitle.textContent = mode === "audio" ? "Burn List" : "Backup Selection";
  if (audioSettings) audioSettings.style.display = mode === "audio" ? "" : "none";
  if (musicSettings) musicSettings.style.display = mode === "audio" ? "none" : "";
  _refreshMode?.();
}
