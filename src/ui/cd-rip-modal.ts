// ── CD rip modal ──
//
// Options + progress for ripping all tracks from the active audio CD.

import * as bridge from "../../bridge.js";
import * as config from "../../config.js";
import { getCdState, type CdDrive, type CdMetadata } from "../player/cd-store.js";
import { refreshCd } from "../player/cd-actions.js";
import { applyScrollbar } from "./scrollbar.js";
import { closeOnOutsideClick } from "./modal-helpers.js";

const JOB = "rip";
let _overlay: HTMLElement | null = null;
let _ripping = false;
let _unsubs: Array<() => void> = [];

function currentMeta(): CdMetadata | null {
  const state = getCdState();
  const drive = state.activeDrive;
  if (!drive) return null;
  return state.metadata?.disc_id === drive.disc_id ? state.metadata : null;
}

function closeModal(): void {
  if (_ripping) return;
  _unsubs.forEach((off) => {
    try { off(); } catch (_) {}
  });
  _unsubs = [];
  _overlay?.remove();
  _overlay = null;
}

function logLine(log: HTMLElement, line: string): void {
  const row = document.createElement("div");
  row.textContent = line;
  log.appendChild(row);
  while (log.childElementCount > 250) log.firstElementChild?.remove();
  log.scrollTop = log.scrollHeight;
}

function setStatus(status: HTMLElement, text: string): void {
  status.textContent = text;
}

export function openCdRipModal(): void {
  if (_overlay) return;
  const state = getCdState();
  const drive = state.activeDrive;
  if (!drive || !drive.tracks.length) return;
  const meta = currentMeta();
  const artist = meta?.artist || "Unknown Artist";
  const album = meta?.album || "Audio CD";
  const count = drive.tracks.length;

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "cd-rip-modal";
  overlay.innerHTML = `
    <div class="modal-box" style="width:560px; position:relative; font-size:calc(14px + var(--font-offset));">
      <div class="modal-header">
        <h3 style="margin:0;"><i class="fas fa-download" style="color:var(--accent); margin-right:8px;"></i>Rip CD</h3>
        <button class="icon-btn" id="cd-rip-close" title="Close"><i class="fas fa-times"></i></button>
      </div>
      <div class="modal-content" style="display:flex; flex-direction:column; gap:10px;">
        <div style="font-size:calc(12px + var(--font-offset)); color:var(--text-muted); margin-bottom:2px;">
          ${count} track${count === 1 ? "" : "s"} · ${album} · ${artist}
        </div>

        <div>
          <div style="font-weight:600; margin-bottom:4px;">Destination</div>
          <div style="display:flex; gap:6px;">
            <input type="text" id="cd-rip-destination" placeholder="~/Music" style="flex:1; min-width:0; background:var(--bg-dark); color:var(--text-main); border:1px solid var(--border); border-radius:6px; padding:7px 10px; font-size:calc(13px + var(--font-offset)); font-family:inherit;">
            <button class="btn" id="cd-rip-browse" title="Choose folder" style="height:34px; padding:0 10px;"><i class="fas fa-folder-open"></i></button>
          </div>
          <div id="cd-rip-hint" style="font-size:calc(11px + var(--font-offset)); color:var(--text-muted); margin-top:4px;"></div>
        </div>

        <div style="display:flex; align-items:center; gap:8px;">
          <span style="font-weight:600;">Format</span>
          <select id="cd-rip-format" style="flex:1; background:var(--bg-dark); color:var(--text-main); border:1px solid var(--border); border-radius:6px; padding:6px 8px; font-size:calc(13px + var(--font-offset)); font-family:inherit;">
            <option value="flac">FLAC (lossless)</option>
            <option value="wav">WAV</option>
            <option value="aiff">AIFF</option>
            <option value="alac">ALAC (.m4a)</option>
            <option value="aac">AAC (.m4a)</option>
            <option value="mp3">MP3 320</option>
            <option value="opus">Opus 192</option>
            <option value="vorbis">Vorbis q6</option>
          </select>
        </div>

        <label style="display:flex; align-items:center; gap:8px; cursor:pointer;">
          <input type="checkbox" id="cd-rip-add">
          <span>Add ripped tracks to the library</span>
        </label>
        <label style="display:flex; align-items:center; gap:8px; cursor:pointer;">
          <input type="checkbox" id="cd-rip-verify">
          <span>Verify by re-reading the disc (slower)</span>
        </label>
        <label style="display:flex; align-items:center; gap:8px; cursor:pointer;">
          <input type="checkbox" id="cd-rip-eject">
          <span>Eject when finished</span>
        </label>

        <div id="cd-rip-progress-wrap" style="margin-top:4px;">
          <div style="display:flex; justify-content:space-between; gap:8px; font-size:calc(12px + var(--font-offset)); color:var(--text-muted); margin-bottom:5px;">
            <span id="cd-rip-status">Ready</span>
            <span id="cd-rip-percent"></span>
          </div>
          <div style="height:5px; background:var(--bg-dark); border-radius:3px; overflow:hidden;">
            <div id="cd-rip-progress-fill" style="height:100%; width:0%; background:var(--accent); border-radius:3px; transition:width 0.2s ease;"></div>
          </div>
        </div>

        <div id="cd-rip-log" style="height:110px; overflow-y:auto; overflow-x:hidden; background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; padding:8px 10px; font-family:monospace; font-size:calc(11px + var(--font-offset)); color:var(--text-muted); white-space:pre-wrap; scrollbar-width:thin;"></div>

        <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:2px;">
          <button class="btn" id="cd-rip-cancel">Close</button>
          <button class="btn btn-primary" id="cd-rip-start"><i class="fas fa-download"></i> Start Rip</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  _overlay = overlay;

  const box = overlay.querySelector<HTMLElement>(".modal-box")!;
  const destination = overlay.querySelector<HTMLInputElement>("#cd-rip-destination")!;
  const format = overlay.querySelector<HTMLSelectElement>("#cd-rip-format")!;
  const add = overlay.querySelector<HTMLInputElement>("#cd-rip-add")!;
  const verify = overlay.querySelector<HTMLInputElement>("#cd-rip-verify")!;
  const eject = overlay.querySelector<HTMLInputElement>("#cd-rip-eject")!;
  const status = overlay.querySelector<HTMLElement>("#cd-rip-status")!;
  const percent = overlay.querySelector<HTMLElement>("#cd-rip-percent")!;
  const fill = overlay.querySelector<HTMLElement>("#cd-rip-progress-fill")!;
  const log = overlay.querySelector<HTMLElement>("#cd-rip-log")!;
  const start = overlay.querySelector<HTMLButtonElement>("#cd-rip-start")!;
  const cancel = overlay.querySelector<HTMLButtonElement>("#cd-rip-cancel")!;

  destination.value = String(config.get("cd_rip_destination", "") || "");
  const autoFolders = config.get("cd_rip_auto_folders", true) === true;
  const hint = overlay.querySelector<HTMLElement>("#cd-rip-hint");
  if (hint) {
    hint.textContent = autoFolders
      ? "Artist/Album folders are created inside this location."
      : "Files are written directly into this location.";
  }
  format.value = String(config.get("cd_rip_format", "flac") || "flac");
  add.checked = config.get("cd_rip_auto_add", true) === true;
  verify.checked = config.get("cd_rip_verify", false) === true;
  eject.checked = config.get("cd_rip_eject", true) === true;
  applyScrollbar(log, box);
  const content = overlay.querySelector<HTMLElement>(".modal-content");
  if (content) applyScrollbar(content, box);

  closeOnOutsideClick(overlay, () => closeModal());
  overlay.querySelector("#cd-rip-close")?.addEventListener("click", () => closeModal());
  overlay.querySelector("#cd-rip-browse")?.addEventListener("click", async () => {
    const picked = await Promise.resolve(bridge.pickFolder());
    const path = String(picked || "").trim();
    if (path) destination.value = path;
  });

  const setRipping = (on: boolean): void => {
    _ripping = on;
    start.disabled = on;
    cancel.textContent = on ? "Cancel Rip" : "Close";
    listInputs().forEach((el) => { el.disabled = on; });
  };
  const listInputs = (): HTMLElement[] => [
    destination,
    format,
    add,
    verify,
    eject,
    overlay.querySelector<HTMLElement>("#cd-rip-browse")!,
  ];

  cancel.addEventListener("click", () => {
    if (_ripping) {
      bridge.cancelCdRip(JOB);
      setStatus(status, "Cancelling…");
      cancel.disabled = true;
    } else {
      closeModal();
    }
  });

  start.addEventListener("click", async () => {
    if (!bridge.isReady()) return;
    setRipping(true);
    start.disabled = true;
    setStatus(status, "Starting…");
    log.textContent = "";
    fill.style.width = "0%";
    percent.textContent = "";
    try {
      const ok = await Promise.resolve(bridge.ripCd(drive.device, JSON.stringify(drive.tracks), JSON.stringify({
        destination: destination.value.trim(),
        auto_folders: autoFolders,
        format: format.value,
        add_to_library: add.checked,
        verify: verify.checked,
        eject: eject.checked,
        metadata: meta || {},
      })));
      if (!ok) {
        setRipping(false);
        setStatus(status, "Could not start the rip.");
      }
    } catch (e: any) {
      setRipping(false);
      setStatus(status, String(e?.message || "Could not start the rip."));
    }
  });

  _unsubs.push(
    bridge.onCdProgress((job: string, json: string) => {
      if (job !== JOB) return;
      let data: any = {};
      try { data = JSON.parse(json || "{}"); } catch (_) {}
      const pct = Number(data.percent) || 0;
      fill.style.width = `${Math.min(100, pct)}%`;
      percent.textContent = pct ? `${pct}%` : "";
      if (data.title) {
        const prefix = data.phase === "verify" ? "Verifying" : "Ripping";
        setStatus(status, `${prefix} ${data.track}/${data.total}: ${data.title}`);
      }
    }),
    bridge.onCdLog((job: string, line: string) => {
      if (job === JOB) logLine(log, line);
    }),
    bridge.onCdDone((job: string, json: string) => {
      if (job !== JOB) return;
      setRipping(false);
      let data: any = {};
      try { data = JSON.parse(json || "{}"); } catch (_) {}
      if (data.cancelled) {
        setStatus(status, "Rip cancelled.");
        return;
      }
      fill.style.width = "100%";
      percent.textContent = "100%";
      const n = data.files?.length || 0;
      const errs = data.errors?.length || 0;
      setStatus(status, `Ripped ${n} track${n === 1 ? "" : "s"}${errs ? ` · ${errs} failed` : ""}.`);
      document.dispatchEvent(new Event("library-songs-changed"));
      document.dispatchEvent(new Event("library-import-done"));
      cancel.disabled = false;
      refreshCd();
    }),
    bridge.onCdError((job: string, message: string) => {
      if (job !== JOB) return;
      setRipping(false);
      setStatus(status, message || "Rip failed.");
      cancel.disabled = false;
      refreshCd();
    }),
  );
}
