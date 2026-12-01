import * as bridge from "../../bridge.js";
import * as config from "../../config.js";
import { applyScrollbar } from "./scrollbar.js";
import { loadBurnLibrary, mountBurnBrowser } from "./cd-burn-browser.ts";
import { askConvertConflicts, type ConvertConflict } from "./convert-conflict-modal.ts";

let _mounted = false;
let _queue: any[] = [];
let _running = false;
let _conflictOpen = false;
let _logLatest = "";

const FORMATS: Array<[string, Array<[string, string]>]> = [
  ["Lossy", [
    ["mp3", "MP3"], ["aac", "AAC (.m4a)"], ["opus", "Opus"],
    ["vorbis", "Vorbis (.ogg)"],
  ]],
  ["Lossless", [
    ["flac", "FLAC"], ["alac", "ALAC (.m4a)"], ["wav", "WAV"], ["aiff", "AIFF"],
  ]],
];

const QUALITY: Record<string, Array<[string, string]>> = {
  mp3: [["128", "128 kbps"], ["192", "192 kbps"], ["256", "256 kbps"], ["320", "320 kbps"]],
  aac: [["128", "128 kbps"], ["192", "192 kbps"], ["256", "256 kbps"], ["320", "320 kbps"]],
  opus: [["96", "96 kbps"], ["128", "128 kbps"], ["192", "192 kbps"], ["256", "256 kbps"]],
  vorbis: [["3", "Quality 3"], ["5", "Quality 5"], ["7", "Quality 7"], ["9", "Quality 9"]],
  flac: [["0", "Fastest"], ["5", "Balanced"], ["8", "Smaller"], ["12", "Maximum"]],
  alac: [["", "Lossless"]], wav: [["", "PCM 16-bit"]], aiff: [["", "PCM 16-bit"]],
};

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c] as string));
}

function queueKey(item: any): string {
  if (item.type === "song") return `song:${item.id}`;
  if (item.type === "album") return `album:${item.artist || ""}:${item.album || ""}`;
  if (item.type === "artist") return `artist:${item.artist || ""}`;
  if (item.type === "playlist") return `playlist:${item.id}`;
  return JSON.stringify(item);
}

function queueIcon(type: string): string {
  if (type === "song") return "fas fa-music";
  if (type === "artist") return "fas fa-user";
  if (type === "playlist") return "fas fa-list";
  return "cd-icon";
}

const TEMPLATE = `
<div class="convert-page">
  <div class="convert-header">
    <div class="convert-title-row">
      <h2>Convert</h2>
      <div id="convert-search-slot" class="convert-search-slot"></div>
    </div>
    <p>Create a converted copy of library tracks in a separate folder.</p>
  </div>
  <div class="cd-burn-workspace convert-workspace">
    <div id="convert-browser-host" class="cd-burn-browser-host">
      <div class="cd-backup-empty" style="padding:40px;">Loading library…</div>
    </div>
    <aside class="cd-burn-builder convert-builder" id="convert-builder">
      <div class="cd-burn-builder-head">
        <div>
          <h3>Conversion Queue</h3>
          <p>Drag tracks or groups here.</p>
        </div>
        <button class="btn" id="convert-clear">Clear</button>
      </div>
      <div id="convert-list" class="cd-burn-list"></div>
      <div id="convert-summary" class="cd-burn-summary">Nothing selected.</div>
      <div class="cd-burn-settings">
        <div class="cd-burn-field">
          <div class="cd-burn-field-label-row">
            <span>Output Folder</span>
            <button class="icon-btn" id="convert-browse" title="Choose folder"><i class="fas fa-folder-open"></i></button>
          </div>
          <input id="convert-output" type="text" placeholder="Choose an output folder">
        </div>
        <div class="cd-burn-field"><span>Format</span><select id="convert-format" class="cd-backup-select"></select></div>
        <div class="cd-burn-field"><span>Quality</span><select id="convert-quality" class="cd-backup-select"></select></div>
        <div class="cd-burn-field"><span>Layout</span><select id="convert-layout" class="cd-backup-select"><option value="preserve">Preserve original structure</option><option value="artist_album">Artist / Album / Track - Title</option></select></div>
        <div class="cd-burn-field"><span>Duplicate songs</span><select id="convert-duplicates" class="cd-backup-select"><option value="ask">Ask per file</option><option value="skip">Skip</option><option value="overwrite">Overwrite</option><option value="copy">Create copy</option></select></div>
        <div class="cd-burn-field"><span>Encoding cores</span><select id="convert-workers" class="cd-backup-select"><option value="1">1</option></select></div>
      </div>
      <div class="cd-backup-progress">
        <div class="cd-backup-progress-head"><span id="convert-status">Ready</span><span id="convert-percent"></span></div>
        <div class="cd-backup-progress-track"><div id="convert-progress-fill"></div></div>
      </div>
      <div class="cd-burn-actions">
        <button class="btn" id="convert-cancel" disabled>Cancel</button>
        <button class="btn btn-primary" id="convert-start"><i class="fas fa-file-export"></i> Convert</button>
      </div>
      <details class="cd-burn-log-wrap">
        <summary><span>Log</span><span id="convert-log-latest" class="cd-burn-log-latest"></span></summary>
        <div id="convert-log" class="cd-backup-log"></div>
      </details>
    </aside>
  </div>
</div>`;

export function mountConvert(): void {
  if (_mounted) return;
  const host = document.getElementById("section-convert");
  if (!host) return;
  _mounted = true;
  host.innerHTML = TEMPLATE;

  const browserHost = document.getElementById("convert-browser-host")!;
  const listEl = document.getElementById("convert-list")!;
  const summaryEl = document.getElementById("convert-summary")!;
  const logEl = document.getElementById("convert-log")!;
  const logLatestEl = document.getElementById("convert-log-latest");
  const statusEl = document.getElementById("convert-status")!;
  const percentEl = document.getElementById("convert-percent")!;
  const fillEl = document.getElementById("convert-progress-fill")!;
  const outputInput = document.getElementById("convert-output") as HTMLInputElement;
  const formatSelect = document.getElementById("convert-format") as HTMLSelectElement;
  const qualitySelect = document.getElementById("convert-quality") as HTMLSelectElement;
  const layoutSelect = document.getElementById("convert-layout") as HTMLSelectElement;
  const duplicateSelect = document.getElementById("convert-duplicates") as HTMLSelectElement;
  const workersSelect = document.getElementById("convert-workers") as HTMLSelectElement;
  const startBtn = document.getElementById("convert-start") as HTMLButtonElement;
  const cancelBtn = document.getElementById("convert-cancel") as HTMLButtonElement;

  applyScrollbar(listEl, null, 0, 'aria-scrollbar-main');
  applyScrollbar(logEl, null, 0, 'aria-scrollbar-main');
  const builder = document.getElementById("convert-builder");
  const convertPanel = document.getElementById("convert-panel");
  if (builder && convertPanel) convertPanel.appendChild(builder);
  if (builder) applyScrollbar(builder, null, 0, 'aria-scrollbar-main');

  const syncConvertPanel = (): void => {
    if (!convertPanel) return;
    const active = (window.location.hash || "").startsWith("#/convert");
    convertPanel.style.display = active ? "flex" : "none";
  };
  window.addEventListener("hashchange", syncConvertPanel);
  syncConvertPanel();

  const setStatus = (text: string): void => { statusEl.textContent = text; };
  const setRunning = (on: boolean): void => {
    _running = on;
    [outputInput, formatSelect, qualitySelect, layoutSelect, duplicateSelect, workersSelect, startBtn]
      .forEach((el) => { (el as HTMLInputElement).disabled = on; });
    cancelBtn.disabled = !on;
  };
  const log = (line: string): void => {
    const row = document.createElement("div");
    row.textContent = line;
    logEl.appendChild(row);
    while (logEl.childElementCount > 300) logEl.firstElementChild?.remove();
    logEl.scrollTop = logEl.scrollHeight;
    _logLatest = line;
    if (logLatestEl) {
      logLatestEl.textContent = line;
      logLatestEl.title = line;
    }
  };
  const clearLog = (): void => {
    logEl.innerHTML = "";
    _logLatest = "";
    if (logLatestEl) {
      logLatestEl.textContent = "";
      logLatestEl.removeAttribute("title");
    }
  };

  const saveSettings = (): void => {
    config.set("convert_output_dir", outputInput.value.trim());
    config.set("convert_format", formatSelect.value);
    config.set("convert_quality", qualitySelect.value);
    config.set("convert_layout", layoutSelect.value);
    config.set("convert_duplicates", duplicateSelect.value);
    config.set("convert_workers", Math.max(1, Number(workersSelect.value) || 1));
  };

  const refreshQuality = (): void => {
    const fmt = formatSelect.value || "mp3";
    const choices = QUALITY[fmt] || [["", "Default"]];
    const saved = String(config.get("convert_quality", "") || "");
    qualitySelect.innerHTML = choices.map(([value, label]) =>
      `<option value="${esc(value)}">${esc(label)}</option>`).join("");
    if (choices.some(([value]) => value === saved)) qualitySelect.value = saved;
    else qualitySelect.value = choices[0]?.[0] || "";
    qualitySelect.disabled = choices.length <= 1 || _running;
  };

  const renderQueue = (): void => {
    if (!_queue.length) {
      listEl.innerHTML = `<div class="cd-backup-empty">Nothing added yet.</div>`;
      summaryEl.textContent = "Nothing selected.";
      startBtn.disabled = true;
      return;
    }
    listEl.innerHTML = _queue.map((item, index) => `
      <div class="cd-burn-list-row" data-convert-index="${index}">
        <span class="cd-burn-list-icon"><i class="${queueIcon(item.type)}"></i></span>
        <span class="cd-burn-list-text">${esc(item.label || "")}<small>${esc(item.type)}${item.artist && item.type !== "artist" ? ` — ${esc(item.artist)}` : ""}</small></span>
        <button class="icon-btn" data-remove-convert="${index}" title="Remove"><i class="fas fa-times"></i></button>
      </div>`).join("");
    summaryEl.textContent = `${_queue.length} item${_queue.length === 1 ? "" : "s"} selected.`;
    startBtn.disabled = _running;
  };

  const addItem = (item: any): void => {
    const key = queueKey(item);
    if (_queue.some((existing) => queueKey(existing) === key)) return;
    _queue.push(item);
    renderQueue();
  };

  const handleDrop = (payload: any): void => {
    if (!payload || !payload.kind) return;
    if (payload.kind === "song" && payload.song) {
      addItem({
        type: "song", id: Number(payload.song.id) || 0,
        label: String(payload.song.title || "Unknown"),
        artist: String(payload.song.artist || ""),
        album: String(payload.song.album || ""),
      });
    } else if (payload.kind === "album") {
      addItem({ type: "album", album: payload.album || "", artist: payload.artist || "", label: payload.album || "Album" });
    } else if (payload.kind === "artist") {
      addItem({ type: "artist", artist: payload.artist || "", label: payload.artist || "Artist" });
    } else if (payload.kind === "playlist") {
      addItem({ type: "playlist", id: Number(payload.id) || 0, label: payload.name || "Playlist" });
    }
  };

  listEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const remove = target.closest<HTMLElement>("[data-remove-convert]");
    if (remove?.dataset.removeConvert != null) {
      _queue.splice(Number(remove.dataset.removeConvert), 1);
      renderQueue();
    }
  });
  listEl.addEventListener("dragover", (event) => {
    event.preventDefault();
    listEl.classList.add("drag-over");
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  });
  listEl.addEventListener("dragleave", () => listEl.classList.remove("drag-over"));
  listEl.addEventListener("drop", (event) => {
    event.preventDefault();
    listEl.classList.remove("drag-over");
    let raw = event.dataTransfer?.getData("application/aria-burn") || "";
    if (!raw) raw = (window as any).__lastBurnDrag || "";
    try { handleDrop(JSON.parse(raw || "{}")); } catch (_) {}
    (window as any).__lastBurnDrag = null;
  });

  document.getElementById("convert-clear")?.addEventListener("click", () => {
    _queue = [];
    renderQueue();
  });
  document.getElementById("convert-browse")?.addEventListener("click", () => {
    Promise.resolve(bridge.pickFolder()).then((picked: any) => {
      const path = String(picked || "").trim();
      if (path) {
        outputInput.value = path;
        saveSettings();
      }
    }).catch(() => {});
  });
  formatSelect.addEventListener("change", () => { refreshQuality(); saveSettings(); });
  [qualitySelect, layoutSelect, duplicateSelect, workersSelect, outputInput].forEach((el) => {
    el.addEventListener("change", saveSettings);
  });
  cancelBtn.addEventListener("click", () => {
    setStatus("Cancelling…");
    bridge.cancelConvert();
  });

  startBtn.addEventListener("click", async () => {
    if (!_queue.length) {
      setStatus("Add tracks or groups first.");
      return;
    }
    const output = outputInput.value.trim();
    if (!output) {
      setStatus("Choose an output folder.");
      outputInput.focus();
      return;
    }
    saveSettings();
    clearLog();
    fillEl.style.width = "0%";
    percentEl.textContent = "";
    setStatus("Starting…");
    setRunning(true);
    try {
      const ok = await Promise.resolve(bridge.startConvert(JSON.stringify({
        selection: _queue,
        output_dir: output,
        format: formatSelect.value,
        quality: qualitySelect.value,
        layout: layoutSelect.value,
        duplicate_action: duplicateSelect.value,
        workers: Math.max(1, Number(workersSelect.value) || 1),
      })));
      if (!ok) {
        setRunning(false);
        setStatus("Could not start conversion.");
      }
    } catch (err: any) {
      setRunning(false);
      setStatus(String(err?.message || err || "Could not start conversion."));
    }
  });

  bridge.onConvertProgress((job: string, json: string) => {
    if (job !== "convert") return;
    let data: any = {};
    try { data = JSON.parse(json || "{}"); } catch (_) {}
    const pct = Number(data.percent) || 0;
    fillEl.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    percentEl.textContent = pct ? `${pct}%` : "";
    if (data.phase === "prepare") setStatus("Preparing conversion…");
    else if (data.phase === "convert") setStatus("Converting files…");
    else if (data.phase === "done") setStatus("Conversion complete.");
  });
  bridge.onConvertDone((job: string, json: string) => {
    if (job !== "convert") return;
    setRunning(false);
    let data: any = {};
    try { data = JSON.parse(json || "{}"); } catch (_) {}
    if (data.cancelled) {
      setStatus("Conversion cancelled.");
    } else if (data.ok === false) {
      setStatus(data.error || "Conversion failed.");
    } else {
      setStatus(`Converted ${data.converted || 0}, skipped ${data.skipped || 0}, failed ${data.failed || 0}.`);
      fillEl.style.width = "100%";
    }
  });
  bridge.onConvertError((job: string, message: string) => {
    if (job !== "convert") return;
    setRunning(false);
    setStatus(message || "Conversion failed.");
  });
  bridge.onConvertLog((job: string, line: string) => {
    if (job === "convert") log(line);
  });
  bridge.onConvertConflicts(async (json: string) => {
    if (_conflictOpen) return;
    _conflictOpen = true;
    let conflicts: ConvertConflict[] = [];
    try { conflicts = JSON.parse(json || "[]"); } catch (_) {}
    const actions = await askConvertConflicts(conflicts);
    _conflictOpen = false;
    if (!actions) {
      bridge.cancelConvert();
      setRunning(false);
      setStatus("Conversion cancelled.");
      return;
    }
    bridge.resolveConvertConflicts(JSON.stringify(actions));
  });

  formatSelect.innerHTML = FORMATS.map(([group, items]) =>
    `<optgroup label="${esc(group)}">${items.map(([value, label]) =>
      `<option value="${esc(value)}">${esc(label)}</option>`).join("")}</optgroup>`).join("");
  formatSelect.value = String(config.get("convert_format", "mp3") || "mp3");
  layoutSelect.value = String(config.get("convert_layout", "preserve") || "preserve");
  duplicateSelect.value = String(config.get("convert_duplicates", "ask") || "ask");
  outputInput.value = String(config.get("convert_output_dir", "") || "");
  refreshQuality();
  const savedQuality = String(config.get("convert_quality", "") || "");
  if ([...qualitySelect.options].some((opt) => opt.value === savedQuality)) qualitySelect.value = savedQuality;

  const initWorkers = async (): Promise<void> => {
    let cores = 1;
    try {
      const raw = await Promise.resolve(bridge.getCpuCount());
      cores = Math.max(1, Number(raw) || 0);
    } catch (_) { cores = 1; }
    if (cores <= 1) cores = Math.max(1, Number(navigator.hardwareConcurrency) || 1);
    workersSelect.innerHTML = Array.from({ length: cores }, (_, i) =>
      `<option value="${i + 1}">${i + 1}</option>`).join("");
    workersSelect.value = String(Math.max(1, Math.min(cores,
      Number(config.get("convert_workers", 1)) || 1)));
  };

  void (async () => {
    await initWorkers();
    try {
      const data = await loadBurnLibrary();
      mountBurnBrowser(browserHost, data);
      const browserSearch = browserHost.querySelector<HTMLElement>(".library-search-bar");
      const searchSlot = document.getElementById("convert-search-slot");
      if (browserSearch && searchSlot) searchSlot.appendChild(browserSearch);
    } catch (_) {
      browserHost.innerHTML = `<div class="cd-backup-empty">Could not load library.</div>`;
    }
    renderQueue();
  })();

  setRunning(false);
  renderQueue();
}
