// ── Audio CD burner ──
//
// Search the library, build a gapless track order, then write a Red Book CD.

import * as bridge from "../../bridge.js";
import * as config from "../../config.js";
import { applyScrollbar } from "./scrollbar.js";
import { selectCdDrive } from "../player/cd-actions.js";

let _mounted = false;
let _songs: any[] = [];
let _order: any[] = [];
let _running = false;
let _writing = false;
let _device = "";
let _media: any = {};

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c] as string));
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes; let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function totalMs(): number {
  return _order.reduce((sum, song) => sum + (Number(song.duration_ms) || 0), 0);
}

function hasSong(id: number): boolean {
  return _order.some((song) => Number(song.id) === id);
}

export function mountCdAudioBurn(): void {
  const host = document.getElementById("cd-audio-burn-ui");
  if (!host || _mounted) return;
  _mounted = true;
  host.innerHTML = `
    <div class="cd-backup-ui">
      <div class="cd-backup-toolbar">
        <div><h3 class="cd-backup-title">Audio CD</h3><p class="cd-backup-subtitle">Choose tracks, set the burn order, and write a gapless Red Book CD with CD-Text.</p></div>
        <div style="display:flex; gap:8px;"><button class="btn" id="cd-audio-clear"><i class="fas fa-trash"></i> Clear</button></div>
      </div>
      <div class="cd-backup-grid">
        <div class="cd-backup-pane">
          <div class="cd-backup-pane-title">Burn Order</div>
          <div id="cd-audio-order" class="cd-backup-list"></div>
        </div>
        <div class="cd-backup-pane">
          <div class="cd-backup-pane-title">Add Tracks</div>
          <div class="library-search-bar" style="width:100%; margin-bottom:8px;"><i class="fas fa-search"></i><input type="text" id="cd-audio-search" placeholder="Search title, artist, album..."></div>
          <div id="cd-audio-results" class="cd-backup-list"></div>
        </div>
      </div>
      <div class="cd-backup-controls" style="margin-bottom:8px;">
        <label>Format <select id="cd-audio-mode" class="cd-backup-select"><option value="audio">Audio CD</option><option value="mp3">MP3 CD</option></select></label>
        <label>Drive <select id="cd-audio-drive" class="cd-backup-select" style="min-width:220px;"></select></label>
        <label style="flex:1;">Disc Title<input id="cd-audio-title" type="text" value="Aria Audio CD" style="display:block; width:100%; margin-top:4px; background:var(--bg-dark); color:var(--text-main); border:none; border-radius:5px; padding:6px 8px; font-family:inherit;"></label>
        <label style="flex:1;">Disc Artist<input id="cd-audio-artist" type="text" placeholder="Various Artists" style="display:block; width:100%; margin-top:4px; background:var(--bg-dark); color:var(--text-main); border:none; border-radius:5px; padding:6px 8px; font-family:inherit;"></label>
      </div>
      <div class="cd-backup-controls" style="align-items:flex-start; margin-bottom:8px;">
        <div id="cd-audio-settings" style="display:flex; gap:12px; align-items:flex-start; flex-wrap:wrap; margin-left:auto;">
          <div style="display:flex; flex-direction:column; gap:4px;">
            <span style="color:var(--text-muted); font-size:calc(11px + var(--font-offset));">Detected Disc</span>
            <span id="cd-audio-media-info" class="cd-backup-estimate" style="margin:0; white-space:nowrap;">Checking drive…</span>
          </div>
          <label style="display:flex; flex-direction:column; gap:4px;">Speed<select id="cd-audio-speed" class="cd-backup-select"><option value="auto">Auto</option><option value="2">2x</option><option value="4">4x</option><option value="8">8x</option><option value="16">16x</option><option value="24">24x</option><option value="48">48x</option></select></label>
          <div style="display:flex; gap:12px; align-items:center; padding-top:17px;">
            <label class="cd-backup-check"><input type="checkbox" id="cd-audio-verify" checked> Verify</label>
            <label class="cd-backup-check"><input type="checkbox" id="cd-audio-eject" checked> Eject</label>
          </div>
        </div>
      </div>
      <div id="cd-audio-mp3-options" class="cd-backup-controls" style="display:none; align-items:flex-start; margin-bottom:8px;">
        <label style="display:flex; flex-direction:column; gap:4px;">Bitrate<select id="cd-audio-bitrate" class="cd-backup-select"><option value="128">128 kbps</option><option value="192" selected>192 kbps</option><option value="256">256 kbps</option><option value="320">320 kbps</option></select></label>
        <label style="display:flex; flex-direction:column; gap:4px;">Layout<select id="cd-audio-layout" class="cd-backup-select"><option value="flat">Flat files</option><option value="folders">Artist / Album folders</option></select></label>
      </div>
      <div class="cd-backup-progress"><div class="cd-backup-progress-head"><span id="cd-audio-status">Ready</span><span id="cd-audio-percent"></span></div><div class="cd-backup-progress-track"><div id="cd-audio-progress-fill"></div></div></div>
      <div style="display:flex; align-items:center; gap:12px; justify-content:space-between; margin-top:8px;">
        <div id="cd-audio-summary" class="cd-backup-estimate" style="margin:0; flex:1; min-width:0;">No tracks selected.</div>
        <div class="cd-backup-actions" style="flex-shrink:0;"><button class="btn" id="cd-audio-cancel" disabled>Cancel</button><button class="btn btn-primary" id="cd-audio-burn"><i class="fas fa-fire"></i> Burn Audio CD</button></div>
      </div>
      <div id="cd-audio-log" class="cd-backup-log"></div>
    </div>`;

  const orderEl = document.getElementById("cd-audio-order")!;
  const resultsEl = document.getElementById("cd-audio-results")!;
  const logEl = document.getElementById("cd-audio-log")!;
  applyScrollbar(orderEl, host);
  applyScrollbar(resultsEl, host);
  applyScrollbar(logEl, host);

  const modeSelect = document.getElementById("cd-audio-mode") as HTMLSelectElement;
  const bitrateSelect = document.getElementById("cd-audio-bitrate") as HTMLSelectElement;
  const layoutSelect = document.getElementById("cd-audio-layout") as HTMLSelectElement;
  const mp3Options = document.getElementById("cd-audio-mp3-options") as HTMLElement;
  const driveSelect = document.getElementById("cd-audio-drive") as HTMLSelectElement;
  const searchInput = document.getElementById("cd-audio-search") as HTMLInputElement;
  const speedSelect = document.getElementById("cd-audio-speed") as HTMLSelectElement;
  const verifyInput = document.getElementById("cd-audio-verify") as HTMLInputElement;
  const ejectInput = document.getElementById("cd-audio-eject") as HTMLInputElement;
  const titleInput = document.getElementById("cd-audio-title") as HTMLInputElement;
  const artistInput = document.getElementById("cd-audio-artist") as HTMLInputElement;
  const burnBtn = document.getElementById("cd-audio-burn") as HTMLButtonElement;
  const cancelBtn = document.getElementById("cd-audio-cancel") as HTMLButtonElement;
  const summaryEl = document.getElementById("cd-audio-summary")!;

  const setStatus = (text: string): void => {
    const el = document.getElementById("cd-audio-status");
    if (el) el.textContent = text;
  };
  const log = (line: string): void => {
    const row = document.createElement("div");
    row.textContent = line;
    logEl.appendChild(row);
    while (logEl.childElementCount > 300) logEl.firstElementChild?.remove();
    logEl.scrollTop = logEl.scrollHeight;
  };

  const updateSummary = (): void => {
    const total = totalMs();
    const mp3 = modeSelect.value === "mp3";
    mp3Options.style.display = mp3 ? "flex" : "none";
    burnBtn.innerHTML = mp3
      ? `<i class="fas fa-fire"></i> Burn MP3 CD`
      : `<i class="fas fa-fire"></i> Burn Audio CD`;
    let over = false;
    const parts = [`${_order.length} track${_order.length === 1 ? "" : "s"}`, formatDuration(total)];
    if (mp3) {
      const bitrate = Number(bitrateSelect.value) || 192;
      const estimated = Math.round(total / 1000 * bitrate * 1000 / 8 * 1.03) + 1024 * 1024;
      const capacity = Number(_media.capacity_bytes) || Math.round((Number(_media.capacity_seconds) || 0) * 150 * 1024);
      over = capacity > 0 && estimated > capacity;
      parts.push(`~${formatBytes(estimated)}`);
      if (capacity > 0) parts.push(`of ${formatBytes(capacity)}`);
    } else {
      const capacityMs = Math.round((Number(_media.capacity_seconds) || 0) * 1000);
      over = capacityMs > 0 && total > capacityMs;
      if (capacityMs > 0) parts.push(`of ${formatDuration(capacityMs)}`);
    }
    summaryEl.textContent = _order.length
      ? `Total: ${parts.join(" · ")}${over ? " — exceeds disc capacity" : ""}`
      : "No tracks selected.";
    const ready = _order.length > 0 && !!_device && !!_media.ok && !!_media.blank && !over;
    burnBtn.disabled = _running || !ready;
    cancelBtn.disabled = !_running || _writing;
  };

  const renderOrder = (): void => {
    if (!_order.length) {
      orderEl.innerHTML = `<div class="cd-backup-empty">No tracks in the burn order.</div>`;
      updateSummary();
      return;
    }
    orderEl.innerHTML = _order.map((song, index) => `
      <div class="cd-backup-node" draggable="true" data-order-index="${index}">
        <span class="cd-backup-node-icon"><i class="fas fa-music"></i></span>
        <span class="cd-backup-node-label">${esc(song.title || "Unknown")} <span style="color:var(--text-muted);">— ${esc(song.artist || "")}</span></span>
        <span style="color:var(--text-muted); font-size:calc(11px + var(--font-offset));">${formatDuration(song.duration_ms)}</span>
        <button class="icon-btn" data-remove-index="${index}" title="Remove"><i class="fas fa-times"></i></button>
      </div>`).join("");
    updateSummary();
  };

  const renderResults = (): void => {
    const query = searchInput.value.trim().toLowerCase();
    const matches = _songs.filter((song) => {
      if (!query) return true;
      return `${song.title || ""} ${song.artist || ""} ${song.album || ""}`.toLowerCase().includes(query);
    }).slice(0, 120);
    if (!matches.length) {
      resultsEl.innerHTML = `<div class="cd-backup-empty">No matching tracks.</div>`;
      return;
    }
    resultsEl.innerHTML = matches.map((song) => {
      const added = hasSong(Number(song.id));
      return `
        <div class="cd-backup-node">
          <span class="cd-backup-node-icon"><i class="fas fa-music"></i></span>
          <span class="cd-backup-node-label">${esc(song.title || "Unknown")} <span style="color:var(--text-muted);">— ${esc(song.artist || "")}</span></span>
          <span style="color:var(--text-muted); font-size:calc(11px + var(--font-offset));">${formatDuration(song.duration_ms)}</span>
          <button class="btn" data-add-index="${_songs.indexOf(song)}" ${added ? "disabled" : ""}>${added ? "Added" : "Add"}</button>
        </div>`;
    }).join("");
  };

  const loadDrives = async (): Promise<void> => {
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
    if (_device) driveSelect.value = _device;
    selectCdDrive(_device);
    void loadMedia();
  };

  const showMediaInfo = (): void => {
    const el = document.getElementById("cd-audio-media-info");
    if (!el) return;
    el.textContent = _media.ok
      ? (_media.is_cd === false
        ? `${_media.media || "Disc"} is not a CD-R/RW`
        : (_media.blank
          ? `Blank ${_media.media || "CD"} · ${_media.capacity_text || "?"} capacity`
          : `${_media.media || "Disc"} is not blank`))
      : (_media.error || "Could not read drive.");
  };

  const loadMedia = (): void => {
    _media = {};
    if (!_device) {
      _media = { ok: false, error: "No optical drive selected." };
      showMediaInfo();
      updateSummary();
      return;
    }
    const el = document.getElementById("cd-audio-media-info");
    if (el) el.textContent = "Checking drive…";
    updateSummary();
    bridge.probeCdAudioMedia(_device);
  };

  const addSong = (song: any): void => {
    if (!song || hasSong(Number(song.id))) return;
    _order.push(song);
    if (!artistInput.value.trim() && _order.length === 1) {
      artistInput.value = String(song.artist || "");
    }
    renderOrder();
    renderResults();
  };

  orderEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const remove = target.closest<HTMLElement>("[data-remove-index]");
    if (remove?.dataset.removeIndex != null) {
      _order.splice(Number(remove.dataset.removeIndex), 1);
      renderOrder();
      renderResults();
    }
  });
  orderEl.addEventListener("dragstart", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-order-index]");
    if (!row?.dataset.orderIndex) return;
    event.dataTransfer?.setData("application/aria-audio-track", row.dataset.orderIndex);
    event.dataTransfer!.effectAllowed = "move";
  });
  orderEl.addEventListener("dragover", (event) => {
    if ((event.target as HTMLElement).closest("[data-order-index]")) event.preventDefault();
  });
  orderEl.addEventListener("drop", (event) => {
    event.preventDefault();
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-order-index]");
    const from = Number(event.dataTransfer?.getData("application/aria-audio-track"));
    if (!target?.dataset.orderIndex || Number.isNaN(from)) return;
    const to = Number(target.dataset.orderIndex);
    if (from === to || from < 0 || from >= _order.length) return;
    const [moved] = _order.splice(from, 1);
    _order.splice(to, 0, moved);
    renderOrder();
  });
  resultsEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const add = target.closest<HTMLElement>("[data-add-index]");
    if (add?.dataset.addIndex == null) return;
    addSong(_songs[Number(add.dataset.addIndex)]);
  });
  searchInput.addEventListener("input", renderResults);
  modeSelect.addEventListener("change", updateSummary);
  bitrateSelect.addEventListener("change", updateSummary);
  layoutSelect.addEventListener("change", updateSummary);
  document.getElementById("cd-audio-clear")?.addEventListener("click", () => {
    _order = [];
    renderOrder();
    renderResults();
  });
  driveSelect.addEventListener("change", () => {
    _device = driveSelect.value;
    selectCdDrive(_device);
    void loadMedia();
  });
  burnBtn.addEventListener("click", async () => {
    if (!_order.length) { setStatus("Add tracks first."); return; }
    if (!_device) { setStatus("No optical drive selected."); return; }
    _running = true;
    _writing = false;
    setStatus("Preparing tracks…");
    logEl.textContent = "";
    (document.getElementById("cd-audio-progress-fill") as HTMLElement).style.width = "0%";
    updateSummary();
    const tracks = _order.map((song) => ({
      id: song.id,
      title: song.title,
      artist: song.artist,
      duration_ms: song.duration_ms,
      file_path: song.file_path,
    }));
    try {
      const ok = await Promise.resolve(bridge.startCdAudioBurn(JSON.stringify({
        device: _device,
        tracks,
        speed: speedSelect.value,
        verify: verifyInput.checked,
        eject: ejectInput.checked,
        title: titleInput.value.trim(),
        artist: artistInput.value.trim(),
        mode: modeSelect.value,
        bitrate: Number(bitrateSelect.value) || 192,
        layout: layoutSelect.value,
      })));
      if (!ok) {
        _running = false;
        setStatus("Could not start the burn.");
        updateSummary();
      }
    } catch (e: any) {
      _running = false;
      setStatus(String(e?.message || "Could not start the burn."));
      updateSummary();
    }
  });
  cancelBtn.addEventListener("click", () => {
    if (_writing) return;
    bridge.cancelCdAudioBurn();
    setStatus("Cancelling…");
    cancelBtn.disabled = true;
  });

  speedSelect.value = String(config.get("cd_burn_speed", "auto") || "auto");
  verifyInput.checked = config.get("cd_burn_verify", true) !== false;
  ejectInput.checked = config.get("cd_burn_eject", true) !== false;

  bridge.onCdProgress((job: string, json: string) => {
    if (job !== "audio-burn") return;
    let data: any = {};
    try { data = JSON.parse(json || "{}"); } catch (_) {}
    const pct = Number(data.percent) || 0;
    const fill = document.getElementById("cd-audio-progress-fill");
    if (fill) fill.style.width = `${Math.min(100, pct)}%`;
    const percent = document.getElementById("cd-audio-percent");
    if (percent) percent.textContent = pct ? `${pct}%` : "";
    if (data.phase === "prepare") setStatus("Preparing WAV tracks…");
    else if (data.phase === "write") {
      _writing = true;
      setStatus("Writing audio CD… (cannot cancel safely)");
      updateSummary();
    } else if (data.phase === "verify") {
      _writing = false;
      setStatus("Verifying disc TOC…");
      updateSummary();
    }
  });
  bridge.onCdLog((job: string, line: string) => {
    if (job === "audio-burn") log(line);
  });
  bridge.onCdDone((job: string, json: string) => {
    if (job !== "audio-burn") return;
    _running = false;
    _writing = false;
    let data: any = {};
    try { data = JSON.parse(json || "{}"); } catch (_) {}
    if (data.cancelled) setStatus("Burn cancelled.");
    else if (data.ok === false) setStatus(data.error || "Burn failed.");
    else {
      const kind = data.format === "mp3" ? "MP3" : "audio";
      setStatus(`Burned ${data.tracks || 0} ${kind} track${data.tracks === 1 ? "" : "s"}${data.verified ? " and verified" : ""}.`);
    }
    const fill = document.getElementById("cd-audio-progress-fill");
    if (fill && data.ok) fill.style.width = "100%";
    updateSummary();
    void loadMedia();
  });
  bridge.onCdError((job: string, message: string) => {
    if (job !== "audio-burn") return;
    _running = false;
    _writing = false;
    setStatus(message || "Burn failed.");
    updateSummary();
  });

  bridge.onCdMediaInfo((kind: string, device: string, json: string) => {
    if (kind !== "audio" || device !== _device) return;
    try { _media = JSON.parse(json || "{}"); } catch (_) { _media = {}; }
    showMediaInfo();
    updateSummary();
  });

  void loadDrives();
  void (async () => {
    try {
      const raw = bridge.getLibrary();
      const json = (raw && typeof raw.then === "function") ? await raw : raw;
      _songs = JSON.parse(json || "[]");
    } catch (_) { _songs = []; }
    renderResults();
  })();
  renderOrder();
}
