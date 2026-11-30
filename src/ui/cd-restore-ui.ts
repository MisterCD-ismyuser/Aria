import * as bridge from "../../bridge.js";
import { getCdState } from "../player/cd-store.js";
import { applyScrollbar } from "./scrollbar.js";

let _mounted = false;
let _summary: any = null;
let _running = false;
let _replaceArmed = false;
let _lastScanKey = "";
let _latestLog = "";
let _targetRoot = "";
let _rootBackupKey = "";

const TEMPLATE = `
<div class="cd-restore-panel">
  <div class="cd-restore-head">
    <div>
      <div class="cd-restore-title"><i class="fas fa-rotate-left"></i> Restore Music Backup</div>
      <div class="cd-restore-subtitle">Scan an Aria backup disc, choose a folder, then merge or replace files.</div>
    </div>
    <button class="btn" id="cd-restore-scan"><i class="fas fa-sync-alt"></i> Scan Disc</button>
  </div>
  <div id="cd-restore-summary" class="cd-restore-summary">Insert an Aria Music Backup disc and press Scan.</div>
  <div id="cd-restore-options" class="cd-burn-settings" style="display:none;">
    <div class="cd-burn-field">
      <span>Restore to</span>
      <div class="cd-restore-root-row">
        <input id="cd-restore-root" type="text" placeholder="/home/user/Music">
        <button class="btn" id="cd-restore-browse">Browse</button>
      </div>
    </div>
    <p class="cd-disc-hint">Merge copies missing files only. Replace overwrites files from the backup but does not delete other files.</p>
    <div class="cd-burn-actions">
      <button class="btn btn-primary" id="cd-restore-merge"><i class="fas fa-code-merge"></i> Merge</button>
      <button class="btn" id="cd-restore-replace"><i class="fas fa-arrows-rotate"></i> Replace…</button>
    </div>
    <div id="cd-restore-warning" class="cd-restore-warning" style="display:none;">Press Confirm Replace to overwrite files that already exist in this folder.</div>
  </div>
  <div class="cd-backup-progress">
    <div class="cd-backup-progress-head"><span id="cd-restore-status">Ready</span><span id="cd-restore-percent"></span></div>
    <div class="cd-backup-progress-track"><div id="cd-restore-progress-fill"></div></div>
  </div>
  <div class="cd-burn-actions">
    <button class="btn" id="cd-restore-cancel" disabled>Cancel</button>
  </div>
  <details class="cd-burn-log-wrap">
    <summary><span>Log</span><span id="cd-restore-log-latest" class="cd-burn-log-latest"></span></summary>
    <div id="cd-restore-log" class="cd-backup-log"></div>
  </details>
  <div id="cd-restore-result" class="cd-restore-result" style="display:none;"></div>
</div>`;

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c] as string));
}

function fmtBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function currentDevice(): string {
  const state = getCdState();
  return state.activeDrive?.device || state.selectedDevice || "";
}

function deviceKey(): string {
  const drive = getCdState().activeDrive;
  return drive ? `${drive.device}|${drive.disc_id}|${drive.media_size_bytes}` : "";
}

function setStatus(text: string): void {
  const el = document.getElementById("cd-restore-status");
  if (el) el.textContent = text;
}

function setResult(html: string): void {
  const el = document.getElementById("cd-restore-result");
  if (!el) return;
  el.innerHTML = html;
  el.style.display = html ? "" : "none";
}

function updateButtons(): void {
  const scan = document.getElementById("cd-restore-scan") as HTMLButtonElement | null;
  const merge = document.getElementById("cd-restore-merge") as HTMLButtonElement | null;
  const replace = document.getElementById("cd-restore-replace") as HTMLButtonElement | null;
  const cancel = document.getElementById("cd-restore-cancel") as HTMLButtonElement | null;
  const browse = document.getElementById("cd-restore-browse") as HTMLButtonElement | null;
  const root = document.getElementById("cd-restore-root") as HTMLInputElement | null;
  if (scan) scan.disabled = _running || !currentDevice();
  if (merge) merge.disabled = _running || !_summary;
  if (replace) replace.disabled = _running || !_summary;
  if (cancel) cancel.disabled = !_running;
  if (browse) browse.disabled = _running;
  if (root) root.disabled = _running;
}

function resetReplace(): void {
  _replaceArmed = false;
  const btn = document.getElementById("cd-restore-replace");
  const warning = document.getElementById("cd-restore-warning");
  if (btn) btn.innerHTML = '<i class="fas fa-arrows-rotate"></i> Replace…';
  if (warning) warning.style.display = "none";
}

function logLine(line: string): void {
  const logEl = document.getElementById("cd-restore-log");
  if (!logEl) return;
  const row = document.createElement("div");
  row.textContent = line;
  logEl.appendChild(row);
  while (logEl.childElementCount > 300) logEl.firstElementChild?.remove();
  logEl.scrollTop = logEl.scrollHeight;
  _latestLog = line;
  const latest = document.getElementById("cd-restore-log-latest");
  if (latest) {
    latest.textContent = line;
    latest.title = line;
  }
}

function clearLog(): void {
  const logEl = document.getElementById("cd-restore-log");
  if (logEl) logEl.innerHTML = "";
  _latestLog = "";
  const latest = document.getElementById("cd-restore-log-latest");
  if (latest) {
    latest.textContent = "";
    latest.removeAttribute("title");
  }
}

function renderSummary(summary: any): void {
  _summary = summary;
  const host = document.getElementById("cd-restore-summary");
  const options = document.getElementById("cd-restore-options");
  const root = document.getElementById("cd-restore-root") as HTMLInputElement | null;
  if (!host) return;
  if (!summary || summary.ok === false) {
    host.innerHTML = `<span class="cd-meta-warn">${esc(summary?.error || "No Aria backup found on this disc.")}</span>`;
    if (options) options.style.display = "none";
    setResult("");
    updateButtons();
    return;
  }
  const includes = summary.includes || {};
  const includeText = [
    includes.artwork ? "artwork" : "",
    includes.lyrics ? "lyrics" : "",
  ].filter(Boolean).join(", ") || "music files";
  const restored = Array.isArray(summary.restored_volumes) ? summary.restored_volumes : [];
  const remaining = Array.isArray(summary.missing_volumes) ? summary.missing_volumes : [];
  const restoredText = restored.length ? `Restored: ${restored.join(", ")} · ` : "";
  const progressText = remaining.length
    ? `${restoredText}Not yet restored: ${remaining.join(", ")}`
    : "All volumes restored for this backup set.";
  const duplicate = summary.duplicate_recent
    ? `<div class="cd-restore-warning">Volume ${summary.volume || 1} was restored within the last 24 hours. Restoring it again may overwrite files.</div>`
    : "";
  host.innerHTML = `
    <div class="cd-restore-summary-title">${esc(summary.label || "Aria backup")}</div>
    <div class="cd-restore-facts">
      <span>Volume ${summary.volume || 1} of ${summary.volumes_total || 1}</span>
      <span>${Number(summary.file_count) || 0} files</span>
      <span>${fmtBytes(Number(summary.total_bytes) || 0)}</span>
      <span>Aria ${esc(summary.app_version || "?")}</span>
      <span>${esc(summary.created_utc || "")}</span>
    </div>
    <div class="cd-restore-facts">${esc(progressText)}</div>
    <div class="cd-disc-hint">Includes: ${esc(includeText)}</div>
    ${duplicate}`;
  if (options) options.style.display = "";
  if (root && summary.root_hint) {
    if (!_targetRoot || _rootBackupKey !== String(summary.backup_key || "")) {
      _targetRoot = String(summary.root_hint);
    }
    _rootBackupKey = String(summary.backup_key || "");
    root.value = _targetRoot;
  }
  setResult("");
  updateButtons();
}

function scanDisc(): void {
  const device = currentDevice();
  if (!device) {
    setStatus("No optical drive selected.");
    return;
  }
  setResult("");
  _summary = null;
  const options = document.getElementById("cd-restore-options");
  if (options) options.style.display = "none";
  setStatus("Scanning backup disc…");
  resetReplace();
  updateButtons();
  try {
    const started = bridge.scanCdRestore(device);
    Promise.resolve(started).then((ok: any) => {
      if (ok === false) setStatus("Could not start scanning.");
    }).catch(() => setStatus("Could not start scanning."));
  } catch (_) {
    setStatus("Could not start scanning.");
  }
}

function startRestore(mode: "merge" | "replace"): void {
  if (!_summary || _running) return;
  const rootEl = document.getElementById("cd-restore-root") as HTMLInputElement | null;
  const target = String(rootEl?.value || "").trim();
  if (!target) {
    setStatus("Choose a restore folder.");
    rootEl?.focus();
    return;
  }
  _targetRoot = target;
  _running = true;
  clearLog();
  resetReplace();
  setResult("");
  setStatus(mode === "replace" ? "Starting replace…" : "Starting merge…");
  const fill = document.getElementById("cd-restore-progress-fill");
  const percent = document.getElementById("cd-restore-percent");
  if (fill) fill.style.width = "0%";
  if (percent) percent.textContent = "";
  updateButtons();
  try {
    const started = bridge.startCdRestore(mode, target);
    Promise.resolve(started).then((ok: any) => {
      if (ok === false) {
        _running = false;
        setStatus("Could not start restore.");
        updateButtons();
      }
    }).catch((err: any) => {
      _running = false;
      setStatus(String(err?.message || err || "Could not start restore."));
      updateButtons();
    });
  } catch (err: any) {
    _running = false;
    setStatus(String(err?.message || err || "Could not start restore."));
    updateButtons();
  }
}

function onProgress(job: string, json: string): void {
  if (job !== "restore") return;
  let data: any = {};
  try { data = JSON.parse(json || "{}"); } catch (_) {}
  const pct = Number(data.percent) || 0;
  const fill = document.getElementById("cd-restore-progress-fill");
  const percent = document.getElementById("cd-restore-percent");
  if (fill) fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  if (percent) percent.textContent = pct ? `${pct}%` : "";
  if (data.phase === "prepare") setStatus("Preparing restore…");
  else if (data.phase === "copy") setStatus("Copying files… (cannot cancel safely once a file is being written)");
  else if (data.phase === "import") setStatus("Scanning restored folders into the library…");
  else if (data.phase === "done") setStatus("Restore complete.");
}

function onDone(job: string, json: string): void {
  if (job !== "restore") return;
  _running = false;
  let data: any = {};
  try { data = JSON.parse(json || "{}"); } catch (_) {}
  if (data.cancelled) setStatus("Restore cancelled.");
  else if (data.ok === false) setStatus("Restore finished with errors.");
  else setStatus("Restore complete.");
  const lines = [
    `${data.copied || 0} copied`,
    `${data.skipped || 0} skipped`,
    `${data.failed || 0} failed`,
    `${data.imported || 0} imported into library`,
  ];
  const remaining = Array.isArray(data.missing_volumes) ? data.missing_volumes : [];
  const nextVolume = remaining.length
    ? `<div class="cd-restore-next">Not yet restored: volume${remaining.length === 1 ? "" : "s"} ${remaining.join(", ")}. Insert the remaining disc and press Scan.</div>`
    : `<div class="cd-restore-next">All volumes for this backup set are restored.</div>`;
  const errors = Array.isArray(data.errors) && data.errors.length
    ? `<div class="cd-restore-errors">${data.errors.slice(0, 12).map((line: string) => `<div>${esc(line)}</div>`).join("")}</div>`
    : "";
  setResult(`<div class="cd-restore-result-line">${lines.join(" · ")}</div>${nextVolume}${errors}`);
  const fill = document.getElementById("cd-restore-progress-fill");
  if (fill && data.ok !== false && !data.cancelled) fill.style.width = "100%";
  updateButtons();
}

function onError(job: string, message: string): void {
  if (job !== "restore") return;
  _running = false;
  setStatus(message || "Restore failed.");
  setResult(`<div class="cd-restore-result-line cd-meta-warn">${esc(message || "Restore failed.")}</div>`);
  updateButtons();
}

export function mountCdRestore(): void {
  if (_mounted) return;
  const host = document.getElementById("cd-restore-body");
  if (!host) return;
  _mounted = true;
  host.innerHTML = TEMPLATE;
  const logEl = document.getElementById("cd-restore-log");
  if (logEl) applyScrollbar(logEl, null, 0, 'aria-scrollbar-main');

  document.getElementById("cd-restore-scan")?.addEventListener("click", scanDisc);
  const rootInput = document.getElementById("cd-restore-root") as HTMLInputElement | null;
  rootInput?.addEventListener("input", () => {
    _targetRoot = String(rootInput.value || "").trim();
  });
  document.getElementById("cd-restore-browse")?.addEventListener("click", () => {
    Promise.resolve(bridge.pickFolder()).then((folder: any) => {
      const path = String(folder || "").trim();
      if (path && rootInput) {
        rootInput.value = path;
        _targetRoot = path;
      }
    }).catch(() => {});
  });
  document.getElementById("cd-restore-merge")?.addEventListener("click", () => {
    resetReplace();
    startRestore("merge");
  });
  document.getElementById("cd-restore-replace")?.addEventListener("click", () => {
    if (!_replaceArmed) {
      _replaceArmed = true;
      const btn = document.getElementById("cd-restore-replace");
      const warning = document.getElementById("cd-restore-warning");
      if (btn) btn.innerHTML = '<i class="fas fa-triangle-exclamation"></i> Confirm Replace';
      if (warning) warning.style.display = "";
      setStatus("Replace will overwrite matching files. Press Confirm Replace.");
      return;
    }
    startRestore("replace");
  });
  document.getElementById("cd-restore-cancel")?.addEventListener("click", () => {
    setStatus("Cancelling…");
    bridge.cancelCdRestore();
  });

  bridge.onCdRestoreReady((json: string) => {
    let summary: any = {};
    try { summary = JSON.parse(json || "{}"); } catch (_) {}
    _lastScanKey = deviceKey();
    renderSummary(summary);
    if (summary?.ok) setStatus("Backup disc ready.");
  });
  bridge.onCdProgress(onProgress);
  bridge.onCdDone(onDone);
  bridge.onCdError(onError);
  bridge.onCdLog((job: string, line: string) => {
    if (job === "restore") logLine(line);
  });
  updateButtons();
}

export function refreshCdRestore(): void {
  mountCdRestore();
  const key = deviceKey();
  if (!_running && key && key !== _lastScanKey) {
    scanDisc();
  }
}
