// ── Music Backup builder ──
//
// Two equal searchable trees: artist → album → song (plus playlists).
// Items move between available and selected panes; ctrl-select + drag works.

import * as bridge from "../../bridge.js";
import * as config from "../../config.js";
import { applyScrollbar } from "./scrollbar.js";
import { selectCdDrive } from "../player/cd-actions.js";
import {
  createTreeState, buildNodes, renderTree, selectionItems,
  addKey, removeKey, toggleExpanded, togglePicked, esc,
} from "./cd-backup-tree.ts";

let _mounted = false;
const _tree = createTreeState();
let _unsubs: Array<() => void> = [];
let _running = false;
let _burnRunning = false;
let _burnWriting = false;
let _burnMediaOk = false;
let _burnDevice = "";
let _estimateTimer: ReturnType<typeof setTimeout> | null = null;
let _estimateSeq = 0;

const MEDIA: Array<[string, string]> = [
  ["dvd_plus_r", "DVD+R (4.7 GB)"],
  ["dvd_plus_r_dl", "DVD+R DL (8.5 GB)"],
  ["bd_r", "BD-R (25 GB)"],
  ["bd_r_dl", "BD-R DL (50 GB)"],
];

function render(): void {
  const available = document.getElementById("cd-backup-available");
  const selected = document.getElementById("cd-backup-selected");
  const aq = (document.getElementById("cd-backup-available-search") as HTMLInputElement | null)?.value.trim().toLowerCase() || "";
  const sq = (document.getElementById("cd-backup-selected-search") as HTMLInputElement | null)?.value.trim().toLowerCase() || "";
  if (available) available.innerHTML = renderTree(_tree, "available", aq);
  if (selected) selected.innerHTML = renderTree(_tree, "selected", sq);
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes; let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function currentOptions(): any {
  return {
    media: (document.getElementById("cd-backup-media") as HTMLSelectElement | null)?.value || "bd_r",
    label: (document.getElementById("cd-backup-label") as HTMLInputElement | null)?.value.trim() || "Aria Library Backup",
    output_dir: (document.getElementById("cd-backup-output") as HTMLInputElement | null)?.value.trim() || "",
    artwork: (document.getElementById("cd-backup-artwork") as HTMLInputElement | null)?.checked === true,
    lyrics: (document.getElementById("cd-backup-lyrics") as HTMLInputElement | null)?.checked === true,
    split: (document.getElementById("cd-backup-split") as HTMLInputElement | null)?.checked === true,
    keep_images: (document.getElementById("cd-backup-export") as HTMLInputElement | null)?.checked === true
      || !!((document.getElementById("cd-backup-output") as HTMLInputElement | null)?.value.trim()),
    device: _burnDevice,
    speed: (document.getElementById("cd-backup-speed") as HTMLSelectElement | null)?.value || "auto",
    verify: (document.getElementById("cd-backup-verify") as HTMLInputElement | null)?.checked === true,
    eject: (document.getElementById("cd-backup-eject") as HTMLInputElement | null)?.checked === true,
  };
}

function scheduleEstimate(): void {
  if (_estimateTimer) clearTimeout(_estimateTimer);
  _estimateTimer = setTimeout(() => {
    _estimateTimer = null;
    const el = document.getElementById("cd-backup-estimate");
    if (!el) return;
    const items = selectionItems(_tree);
    if (!items.length) { el.textContent = "No items selected."; return; }
    const seq = ++_estimateSeq;
    el.textContent = "Estimating…";
    try {
      const raw = bridge.estimateCdBackup(JSON.stringify(items), JSON.stringify(currentOptions()));
      const apply = (json: any) => {
        if (seq !== _estimateSeq) return;
        let data: any = {};
        try { data = typeof json === "string" ? JSON.parse(json || "{}") : json; } catch (_) {}
        if (!data || data.ok === false) {
          el.textContent = data?.error ? `Estimate failed: ${data.error}` : "Could not estimate selection.";
          return;
        }
        if (!data.songs) { el.textContent = "No files selected."; return; }
        const count = Number(data.songs) || 0;
        const discs = Number(data.discs) || 0;
        const split = (document.getElementById("cd-backup-split") as HTMLInputElement | null)?.checked !== false;
        const overflow = !split && Number(data.bytes) > Number(data.capacity);
        const warning = overflow ? ` · will not fit on one ${data.media || "disc"}` : "";
        el.textContent = `Estimated: ${discs} disc${discs === 1 ? "" : "s"} · ${count.toLocaleString()} song${count === 1 ? "" : "s"} · ${formatBytes(Number(data.bytes) || 0)} (${data.media || "media"})${warning}`;
      };
      if (raw && typeof (raw as any).then === "function") (raw as Promise<any>).then(apply).catch(() => {});
      else apply(raw);
    } catch (_) { el.textContent = "Could not estimate."; }
  }, 300);
}

export function mountCdBackup(): void {
  const host = document.getElementById("cd-backup-ui");
  if (!host || _mounted) return;
  _mounted = true;
  host.innerHTML = `
    <div class="cd-backup-ui">
      <div class="cd-backup-toolbar">
        <div><h3 class="cd-backup-title">Music Backup</h3><p class="cd-backup-subtitle">Select songs, albums, artists, or playlists. Create an ISO, or burn it directly to blank DVD/BD media.</p></div>
        <div style="display:flex; gap:8px;"><button class="btn" id="cd-backup-add-library"><i class="fas fa-layer-group"></i> Add Whole Library</button><button class="btn" id="cd-backup-refresh"><i class="fas fa-sync-alt"></i> Refresh</button></div>
      </div>
      <div class="cd-backup-grid">
        <div class="cd-backup-pane" data-drop="selected">
          <div class="cd-backup-pane-title">Backup selection</div>
          <div class="library-search-bar" style="width:100%; margin-bottom:8px;"><i class="fas fa-search"></i><input type="text" id="cd-backup-selected-search" placeholder="Search selected..."></div>
          <div id="cd-backup-selected" class="cd-backup-list"></div>
        </div>
        <div class="cd-backup-pane" data-drop="available">
          <div class="cd-backup-pane-title">Add from library</div>
          <div class="library-search-bar" style="width:100%; margin-bottom:8px;"><i class="fas fa-search"></i><input type="text" id="cd-backup-available-search" placeholder="Search artists, albums, songs, playlists..."></div>
          <div id="cd-backup-available" class="cd-backup-list"></div>
        </div>
      </div>
      <div class="cd-backup-options" style="justify-content:space-between; align-items:center; gap:16px;">
        <div style="display:flex; align-items:center; gap:12px; flex-wrap:wrap;">
          <span style="color:var(--text-muted); font-size:calc(12px + var(--font-offset));">Include:</span>
          <label class="cd-backup-check"><input type="checkbox" id="cd-backup-artwork" checked> Cover Art</label>
          <label class="cd-backup-check"><input type="checkbox" id="cd-backup-lyrics" checked> Lyrics</label>
        </div>
        <div style="display:flex; align-items:center; gap:12px; flex-wrap:wrap; margin-left:auto;">
          <span style="color:var(--text-muted); font-size:calc(12px + var(--font-offset));">Addn. Options:</span>
          <label class="cd-backup-check"><input type="checkbox" id="cd-backup-split" checked> Split across volumes</label>
          <label class="cd-backup-check"><input type="checkbox" id="cd-backup-export"> Create ISO only</label>
        </div>
      </div>
      <div class="cd-backup-controls" style="margin-bottom:8px;">
        <label>Drive <select id="cd-backup-drive" class="cd-backup-select" style="min-width:220px;"></select></label>
        <label>Media <select id="cd-backup-media" class="cd-backup-select">${MEDIA.map(([k, l]) => `<option value="${k}">${l}</option>`).join("")}</select></label>
        <label id="cd-backup-output-wrap" style="flex:1;"><span id="cd-backup-output-label">Output folder</span><span style="display:flex; gap:6px; margin-top:4px;"><input id="cd-backup-output" type="text" placeholder="~/Aria Backups" style="flex:1; min-width:0; background:var(--bg-dark); color:var(--text-main); border:none; border-radius:5px; padding:6px 8px; font-family:inherit;"><button class="btn" id="cd-backup-browse" title="Choose folder"><i class="fas fa-folder-open"></i></button></span></label>
      </div>
      <div class="cd-backup-controls" style="align-items:flex-start; margin-bottom:8px;">
        <label style="display:flex; flex-direction:column; gap:4px;">Disk Name<input id="cd-backup-label" type="text" value="Aria Library Backup" style="display:block; width:180px; background:var(--bg-dark); color:var(--text-main); border:none; border-radius:5px; padding:6px 8px; font-family:inherit;"></label>
        <div id="cd-burn-settings" style="display:flex; gap:12px; align-items:flex-start; flex-wrap:wrap; margin-left:auto;">
          <div style="display:flex; flex-direction:column; gap:4px;">
            <span style="color:var(--text-muted); font-size:calc(11px + var(--font-offset));">Detected Disk</span>
            <span id="cd-backup-media-info" class="cd-backup-estimate" style="margin:0; white-space:nowrap;">Checking drive…</span>
          </div>
          <label style="display:flex; flex-direction:column; gap:4px;">Speed<select id="cd-backup-speed" class="cd-backup-select"><option value="auto">Auto</option><option value="2">2x</option><option value="4">4x</option><option value="8">8x</option><option value="16">16x</option><option value="24">24x</option><option value="48">48x</option></select></label>
          <div style="display:flex; gap:12px; align-items:center; padding-top:17px;">
            <label class="cd-backup-check"><input type="checkbox" id="cd-backup-verify" checked> Verify</label>
            <label class="cd-backup-check"><input type="checkbox" id="cd-backup-eject" checked> Eject</label>
          </div>
        </div>
      </div>
      <div class="cd-backup-progress"><div class="cd-backup-progress-head"><span id="cd-backup-status">Ready</span><span id="cd-backup-percent"></span></div><div class="cd-backup-progress-track"><div id="cd-backup-progress-fill"></div></div></div>
      <div style="display:flex; align-items:center; gap:12px; justify-content:space-between;">
        <div id="cd-backup-estimate" class="cd-backup-estimate" style="margin:0; flex:1; min-width:0;">No items selected.</div>
        <div class="cd-backup-actions" style="flex-shrink:0;"><button class="btn" id="cd-backup-cancel">Cancel</button><button class="btn" id="cd-backup-continue" style="display:none;">Continue</button><button class="btn btn-primary" id="cd-backup-start"><i class="fas fa-fire"></i> Burn to Disc</button></div>
      </div>
      <div id="cd-backup-log" class="cd-backup-log"></div>
    </div>`;
  const selectedList = document.getElementById("cd-backup-selected")!;
  const availableList = document.getElementById("cd-backup-available")!;
  const logEl = document.getElementById("cd-backup-log")!;
  applyScrollbar(selectedList, host);
  applyScrollbar(availableList, host);
  applyScrollbar(logEl, host);
  const start = document.getElementById("cd-backup-start") as HTMLButtonElement;
  const cancel = document.getElementById("cd-backup-cancel") as HTMLButtonElement;

  const setRunning = (on: boolean, cancelLabel = "Cancel Backup"): void => {
    _running = on;
    start.disabled = on;
    cancel.textContent = on ? cancelLabel : "Cancel";
    host.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button").forEach((el) => {
      if (el !== cancel) el.disabled = on;
    });
    cancel.disabled = _burnWriting;
  };

  const setStatus = (text: string): void => {
    const el = document.getElementById("cd-backup-status");
    if (el) el.textContent = text;
  };
  const log = (line: string): void => {
    const row = document.createElement("div");
    row.textContent = line;
    logEl.appendChild(row);
    while (logEl.childElementCount > 300) logEl.firstElementChild?.remove();
    logEl.scrollTop = logEl.scrollHeight;
  };
  const driveSelect = document.getElementById("cd-backup-drive") as HTMLSelectElement;
  const burnSpeed = document.getElementById("cd-backup-speed") as HTMLSelectElement;
  const burnVerify = document.getElementById("cd-backup-verify") as HTMLInputElement;
  const burnEject = document.getElementById("cd-backup-eject") as HTMLInputElement;
  const exportOnly = document.getElementById("cd-backup-export") as HTMLInputElement;
  const burnSettings = document.getElementById("cd-burn-settings") as HTMLElement;
  const mediaInfo = document.getElementById("cd-backup-media-info") as HTMLElement;
  const continueBtn = document.getElementById("cd-backup-continue") as HTMLButtonElement;
  const startBtn = document.getElementById("cd-backup-start") as HTMLButtonElement;

  const loadDrives = async (): Promise<void> => {
    if (!bridge.isReady()) {
      document.addEventListener("bridge-ready", () => { void loadDrives(); }, { once: true });
      return;
    }
    let status: any = {};
    try {
      const raw = bridge.getCdStatus("");
      const json = (raw && typeof raw.then === "function") ? await raw : raw;
      status = JSON.parse(json || "{}");
      console.log("[aria-player][Backup] cd_status", json);
    } catch (e) {
      console.log("[aria-player][Backup] cd_status failed", String(e));
    }
    const drives = Array.isArray(status.drives) ? status.drives : [];
    driveSelect.innerHTML = drives.length
      ? drives.map((d: any) => `<option value="${esc(d.device)}" ${d.device === status.selected ? "selected" : ""}>${esc(d.label || d.device)} (${esc(d.device)})</option>`).join("")
      : `<option value="">No optical drives found</option>`;
    if (status.selected) driveSelect.value = String(status.selected);
    _burnDevice = driveSelect.value;
    console.log("[aria-player][Backup] drives", drives.length, "selected", _burnDevice);
    selectCdDrive(_burnDevice);
    void loadBurnMedia();
  };

  const showBurnMediaInfo = (info: any): void => {
    if (!mediaInfo) return;
    if (!info || info.ok === false) {
      mediaInfo.textContent = info?.error || "Could not read drive.";
    } else {
      mediaInfo.textContent = info.is_blank
        ? `Blank ${info.media || "disc"} · ${formatBytes(Number(info.capacity_bytes) || 0)} writable`
        : `${info.media || "Disc"} is not blank. Insert blank media.`;
    }
  };

  const loadBurnMedia = (): void => {
    _burnMediaOk = false;
    if (!_burnDevice) {
      showBurnMediaInfo({ ok: false, error: "No optical drive selected." });
      updateAction();
      return;
    }
    if (mediaInfo) mediaInfo.textContent = "Checking drive…";
    updateAction();
    bridge.probeCdBurnMedia(_burnDevice);
  };

  const updateAction = (): void => {
    const hasSelection = selectionItems(_tree).length > 0;
    const exportMode = exportOnly.checked;
    startBtn.innerHTML = exportMode
      ? `<i class="fas fa-box-archive"></i> Create ISO`
      : `<i class="fas fa-fire"></i> Burn to Disc`;
    startBtn.disabled = _running || _burnRunning || !hasSelection || (!exportMode && (!_burnDevice || !_burnMediaOk));
    burnSettings.style.display = exportMode ? "none" : "flex";
    const outputInput = document.getElementById("cd-backup-output") as HTMLInputElement | null;
    const outputLabel = document.getElementById("cd-backup-output-label");
    if (outputInput) {
      outputInput.placeholder = exportMode
        ? "Choose export folder (default ~/Aria Backups)"
        : "Temporary staging in ~/.cache/Aria/cd-staging - choose a folder to keep ISOs";
    }
    if (outputLabel) outputLabel.textContent = exportMode ? "Export folder" : "Staging folder";
    continueBtn.style.display = _burnRunning && continueBtn.dataset.visible === "1" ? "" : "none";
  };

  const updateExportMode = (): void => {
    config.set("cd_backup_export_only", exportOnly.checked);
    updateAction();
  };

  burnSpeed.value = String(config.get("cd_burn_speed", "auto") || "auto");
  burnVerify.checked = config.get("cd_burn_verify", true) !== false;
  burnEject.checked = config.get("cd_burn_eject", true) !== false;
  exportOnly.checked = config.get("cd_backup_export_only", false) === true;

  driveSelect.addEventListener("change", () => {
    void (async () => {
      _burnDevice = driveSelect.value;
      try {
        const raw = bridge.getCdStatus(_burnDevice);
        const json = (raw && typeof raw.then === "function") ? await raw : raw;
        const status = JSON.parse(json || "{}");
        if (status.selected) _burnDevice = String(status.selected);
      } catch (_) {}
      selectCdDrive(_burnDevice);
      void loadBurnMedia();
    })();
  });
  exportOnly.addEventListener("change", updateExportMode);

  continueBtn.addEventListener("click", () => {
    bridge.continueCdBurn();
    continueBtn.style.display = "none";
    continueBtn.dataset.visible = "0";
    setStatus("Continuing…");
  });

  host.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const add = target.closest<HTMLElement>("[data-add-key]");
    if (add?.dataset.addKey) {
      addKey(_tree, add.dataset.addKey);
      render();
      scheduleEstimate();
      updateAction();
      return;
    }
    const remove = target.closest<HTMLElement>("[data-remove-key]");
    if (remove?.dataset.removeKey) {
      removeKey(_tree, remove.dataset.removeKey);
      render();
      scheduleEstimate();
      updateAction();
      return;
    }
    const expand = target.closest<HTMLElement>("[data-expand-key]");
    if (expand?.dataset.expandKey) {
      toggleExpanded(_tree, expand.dataset.expandKey);
      render();
      return;
    }
    const row = target.closest<HTMLElement>("[data-node-key]");
    if (!row?.dataset.nodeKey) return;
    const key = row.dataset.nodeKey;
    if (event.ctrlKey || event.metaKey) {
      togglePicked(_tree, key);
      render();
      return;
    }
    const node = _tree.nodes.get(key);
    if (node?.children.length) {
      toggleExpanded(_tree, key);
      render();
    }
  });

  host.addEventListener("dragstart", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-node-key]");
    if (!row?.dataset.nodeKey) return;
    const key = row.dataset.nodeKey;
    const keys = _tree.picked.has(key) ? Array.from(_tree.picked) : [key];
    event.dataTransfer?.setData("application/aria-backup", JSON.stringify({
      mode: row.dataset.mode, keys,
    }));
    event.dataTransfer!.effectAllowed = "move";
  });
  host.querySelectorAll<HTMLElement>("[data-drop]").forEach((pane) => {
    pane.addEventListener("dragover", (event) => {
      event.preventDefault();
      pane.classList.add("drag-over");
    });
    pane.addEventListener("dragleave", () => pane.classList.remove("drag-over"));
    pane.addEventListener("drop", (event) => {
      event.preventDefault();
      pane.classList.remove("drag-over");
      let payload: any = {};
      try { payload = JSON.parse(event.dataTransfer?.getData("application/aria-backup") || "{}"); } catch (_) { return; }
      if (!Array.isArray(payload.keys)) return;
      if (payload.mode === "available" && pane.dataset.drop === "selected") {
        payload.keys.forEach((k: string) => addKey(_tree, k));
      } else if (payload.mode === "selected" && pane.dataset.drop === "available") {
        payload.keys.forEach((k: string) => removeKey(_tree, k));
      } else {
        return;
      }
      render();
      scheduleEstimate();
      updateAction();
    });
  });

  document.getElementById("cd-backup-add-library")?.addEventListener("click", () => {
    addKey(_tree, "library");
    render();
    scheduleEstimate();
    updateAction();
  });
  document.getElementById("cd-backup-refresh")?.addEventListener("click", () => { void loadSources(); });
  document.getElementById("cd-backup-selected-search")?.addEventListener("input", render);
  document.getElementById("cd-backup-available-search")?.addEventListener("input", render);
  document.getElementById("cd-backup-browse")?.addEventListener("click", async () => {
    const picked = await Promise.resolve(bridge.pickFolder());
    const input = document.getElementById("cd-backup-output") as HTMLInputElement | null;
    if (picked && input) input.value = String(picked);
  });
  document.getElementById("cd-backup-media")?.addEventListener("change", scheduleEstimate);
  host.querySelectorAll<HTMLInputElement>("input[type=checkbox]").forEach((input) => input.addEventListener("change", scheduleEstimate));
  updateExportMode();
  void loadDrives();
  start.addEventListener("click", async () => {
    const items = selectionItems(_tree);
    if (!items.length) { setStatus("Select something to back up first."); return; }
    const exportMode = exportOnly.checked;
    const options = currentOptions();
    if (!exportMode) {
      if (!_burnDevice || !_burnMediaOk) { setStatus("Insert blank media first."); return; }
      options.device = _burnDevice;
      options.speed = burnSpeed.value;
      options.verify = burnVerify.checked;
      options.eject = burnEject.checked;
    }
    _burnWriting = false;
    setRunning(true, exportMode ? "Cancel Export" : "Cancel Burn");
    if (exportMode) _running = true; else _burnRunning = true;
    continueBtn.dataset.visible = "0";
    continueBtn.style.display = "none";
    continueBtn.disabled = true;
    updateAction();
    setStatus("Starting…");
    logEl.textContent = "";
    (document.getElementById("cd-backup-progress-fill") as HTMLElement).style.width = "0%";
    try {
      const ok = exportMode
        ? await Promise.resolve(bridge.startCdBackup(JSON.stringify(items), JSON.stringify(options)))
        : await Promise.resolve(bridge.startCdBackupBurn(JSON.stringify(items), JSON.stringify(options)));
      if (!ok) {
        _running = false;
        _burnRunning = false;
        setRunning(false, "Cancel");
        updateAction();
        setStatus("Could not start the operation.");
      }
    } catch (e: any) {
      _running = false;
      _burnRunning = false;
      setRunning(false, "Cancel");
      updateAction();
      setStatus(String(e?.message || "Could not start the operation."));
    }
  });

  _unsubs.push(
    bridge.onCdProgress((job: string, json: string) => {
      let data: any = {};
      try { data = JSON.parse(json || "{}"); } catch (_) {}
      const pct = Number(data.percent) || 0;
      if (job === "backup") {
        const fill = document.getElementById("cd-backup-progress-fill");
        if (fill) fill.style.width = `${Math.min(100, pct)}%`;
        const percent = document.getElementById("cd-backup-percent");
        if (percent) percent.textContent = pct ? `${pct}%` : "";
        if (data.volume) setStatus(`${data.phase === "hash" ? "Preparing" : "Creating"} volume ${data.volume}/${data.total}…`);
      } else if (job === "burn") {
        const fill = document.getElementById("cd-backup-progress-fill");
        if (fill) fill.style.width = `${Math.min(100, pct)}%`;
        const percent = document.getElementById("cd-backup-percent");
        if (percent) percent.textContent = pct ? `${pct}%` : "";
        if (data.phase === "insert_disc") {
          _burnWriting = false;
          cancel.disabled = false;
          continueBtn.dataset.visible = "1";
          continueBtn.style.display = "";
          continueBtn.disabled = false;
          setStatus(`Insert disc ${data.volume || 1} of ${data.total || 1}, then continue.`);
        } else if (data.phase === "verify") {
          _burnWriting = false;
          cancel.disabled = false;
          setStatus("Verifying disc…");
        } else if (data.phase === "prepare") setStatus("Preparing burn…");
        else if (data.phase === "hash" || data.phase === "image") setStatus(`Creating volume ${data.volume || 1}/${data.total || 1}…`);
        else {
          _burnWriting = true;
          cancel.disabled = true;
          setStatus("Burning disc… (cannot cancel safely)");
        }
      }
    }),
    bridge.onCdLog((job: string, line: string) => {
      if (job === "backup") log(line);
      else if (job === "burn") log(line);
    }),
    bridge.onCdDone((job: string, json: string) => {
      let data: any = {};
      try { data = JSON.parse(json || "{}"); } catch (_) {}
      if (job === "backup") {
        setRunning(false);
        if (data.cancelled) { setStatus("Backup cancelled."); return; }
        const count = data.images?.length || 0;
        setStatus(count ? `Created ${count} backup image${count === 1 ? "" : "s"}.` : "Backup failed.");
        const fill = document.getElementById("cd-backup-progress-fill");
        if (fill && count) fill.style.width = "100%";
      } else if (job === "burn") {
        _burnRunning = false;
        _burnWriting = false;
        setRunning(false, "Cancel");
        continueBtn.dataset.visible = "0";
        continueBtn.style.display = "none";
        updateBurnButton();
        if (data.cancelled) { setStatus("Burn cancelled."); return; }
        if (data.ok === false) { setStatus(data.error || "Burn failed."); return; }
        const burned = Number(data.burned) || 0;
        const volumes = Number(data.volumes) || 0;
        setStatus(burned && volumes ? `Burned ${burned} of ${volumes} disc${volumes === 1 ? "" : "s"}.` : "Burn complete.");
        const fill = document.getElementById("cd-backup-progress-fill");
        if (fill) fill.style.width = "100%";
        void loadBurnMedia();
      }
    }),
    bridge.onCdError((job: string, message: string) => {
      if (job === "backup") {
        setRunning(false);
        setStatus(message || "Backup failed.");
      } else if (job === "burn") {
        _burnRunning = false;
        _burnWriting = false;
        setRunning(false, "Cancel");
        continueBtn.dataset.visible = "0";
        continueBtn.style.display = "none";
        updateBurnButton();
        setStatus(message || "Burn failed.");
      }
    }),
    bridge.onCdMediaInfo((kind: string, device: string, json: string) => {
      if (kind !== "burn" || device !== _burnDevice) return;
      let info: any = {};
      try { info = JSON.parse(json || "{}"); } catch (_) {}
      _burnMediaOk = !!info.ok && !!info.is_blank;
      showBurnMediaInfo(info);
      updateAction();
    }),
  );

  void loadBurnMedia();
  void loadSources();
}

async function loadSources(): Promise<void> {
  const status = document.getElementById("cd-backup-status");
  try {
    const [songsJson, playlistsJson] = await Promise.all([bridge.getLibrary(), bridge.getPlaylists()]);
    buildNodes(_tree, JSON.parse(songsJson || "[]"), JSON.parse(playlistsJson || "[]"));
    render();
    scheduleEstimate();
    if (status) status.textContent = "Ready";
  } catch (_) {
    if (status) status.textContent = "Could not load library.";
  }
}
