// ── CD metadata editor ──
//
// Edits are stored in Aria's local disc cache (keyed by Disc ID + fingerprint)
// and never written to the physical CD.

import * as bridge from "../../bridge.js";
import { getCdState, applyCdMetadata, type CdMetadata } from "../player/cd-store.js";
import { applyScrollbar } from "./scrollbar.js";
import { closeOnOutsideClick } from "./modal-helpers.js";
import { withDoubleClickConfirm } from "./confirm-button.ts";
import { lookupCd } from "../player/cd-actions.js";

let _overlay: HTMLElement | null = null;
let _unsubSaved: (() => void) | null = null;

function toast(message: string): void {
  const el = document.createElement("div");
  el.textContent = message;
  el.className = "aria-toast";
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2800);
}

function close(): void {
  if (_unsubSaved) { _unsubSaved(); _unsubSaved = null; }
  _overlay?.remove();
  _overlay = null;
}

export function openCdMetadataModal(): void {
  if (_overlay) return;
  const state = getCdState();
  const drive = state.activeDrive;
  if (!drive || !drive.disc_id) return;
  const meta: CdMetadata | null =
    state.metadata && state.metadata.disc_id === drive.disc_id
      ? state.metadata
      : null;
  const albumArtist = meta?.album_artist || meta?.artist || "Unknown Artist";
  const albumTitle = meta?.album || "Audio CD";

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "cd-metadata-modal";
  overlay.innerHTML = `
    <div class="modal-box" style="width:680px; height:78vh; position:relative; font-size:calc(14px + var(--font-offset));">
      <div class="modal-header">
        <h3 style="margin:0;"><i class="fas fa-pen-to-square" style="color:var(--accent); margin-right:8px;"></i>Edit CD Info</h3>
        <button class="icon-btn" id="cd-meta-close" title="Close"><i class="fas fa-times"></i></button>
      </div>
      <div class="modal-content" style="display:flex; flex-direction:column; gap:10px; min-height:0;">
        <div style="display:flex; gap:10px; align-items:flex-start; padding:9px 11px; border:1px solid var(--border); background:var(--bg-dark); border-radius:6px; color:var(--text-muted); font-size:calc(12px + var(--font-offset));">
          <i class="fas fa-circle-info" style="color:var(--accent); margin-top:1px;"></i>
          <div style="flex:1;">Edits are stored in Aria for this disc only. They are not written to the CD itself.</div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
          <div style="grid-column:1/-1; display:flex; align-items:center; gap:8px;">
            <span style="width:92px; color:var(--text-muted);">Album</span>
            <input type="text" id="cd-meta-album" style="flex:1; min-width:0; background:var(--bg-dark); color:var(--text-main); border:1px solid var(--border); border-radius:6px; padding:7px 10px; font-size:calc(13px + var(--font-offset)); font-family:inherit;">
          </div>
          <div style="display:flex; align-items:center; gap:8px;">
            <span style="width:92px; color:var(--text-muted);">Album artist</span>
            <input type="text" id="cd-meta-artist" style="flex:1; min-width:0; background:var(--bg-dark); color:var(--text-main); border:1px solid var(--border); border-radius:6px; padding:7px 10px; font-size:calc(13px + var(--font-offset)); font-family:inherit;">
          </div>
          <div style="display:flex; align-items:center; gap:8px;">
            <span style="width:92px; color:var(--text-muted);">Year</span>
            <input type="text" id="cd-meta-year" placeholder="YYYY" style="flex:1; min-width:0; background:var(--bg-dark); color:var(--text-main); border:1px solid var(--border); border-radius:6px; padding:7px 10px; font-size:calc(13px + var(--font-offset)); font-family:inherit;">
          </div>
          <div style="grid-column:1/-1; display:flex; align-items:center; gap:8px;">
            <span style="width:92px; color:var(--text-muted);">Genre</span>
            <input type="text" id="cd-meta-genre" style="flex:1; min-width:0; background:var(--bg-dark); color:var(--text-main); border:1px solid var(--border); border-radius:6px; padding:7px 10px; font-size:calc(13px + var(--font-offset)); font-family:inherit;">
          </div>
        </div>

        <div style="display:flex; align-items:center; justify-content:space-between; margin-top:4px;">
          <div style="font-weight:600;">Tracks</div>
          <div style="font-size:calc(11px + var(--font-offset)); color:var(--text-muted);">Track artists can differ for compilations.</div>
        </div>
        <div id="cd-meta-tracks" style="flex:1; min-height:0; overflow-y:auto; overflow-x:hidden; border:1px solid var(--border); border-radius:6px; background:var(--bg-dark); scrollbar-width:thin;"></div>

        <div style="display:flex; justify-content:flex-end; gap:8px; flex-shrink:0;">
          <button class="btn" id="cd-meta-forget" style="margin-right:auto; color:#ff6b6b;"><i class="fas fa-trash-alt"></i> Forget saved info</button>
          <button class="btn" id="cd-meta-cancel">Cancel</button>
          <button class="btn btn-primary" id="cd-meta-save"><i class="fas fa-floppy-disk"></i> Save to Aria</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  _overlay = overlay;

  const box = overlay.querySelector<HTMLElement>(".modal-box")!;
  const content = overlay.querySelector<HTMLElement>(".modal-content")!;
  const trackList = overlay.querySelector<HTMLElement>("#cd-meta-tracks")!;
  const albumInput = overlay.querySelector<HTMLInputElement>("#cd-meta-album")!;
  const artistInput = overlay.querySelector<HTMLInputElement>("#cd-meta-artist")!;
  const yearInput = overlay.querySelector<HTMLInputElement>("#cd-meta-year")!;
  const genreInput = overlay.querySelector<HTMLInputElement>("#cd-meta-genre")!;
  albumInput.value = albumTitle;
  artistInput.value = albumArtist;
  yearInput.value = meta?.year || "";
  genreInput.value = meta?.genre || "";
  trackList.innerHTML = drive.tracks.map((track, index) => {
    const tm = meta?.found ? meta.tracks[String(track.number)] : null;
    const title = tm?.title || track.title || `Track ${track.number}`;
    const artist = tm?.artist || (meta?.found ? albumArtist : "");
    return `
      <div class="cd-meta-track-row" style="display:grid; grid-template-columns:34px 1fr 1fr; gap:8px; align-items:center; padding:6px 10px; border-bottom:1px solid var(--border);">
        <span style="color:var(--text-muted); font-variant-numeric:tabular-nums;">${track.number}</span>
        <input data-track="${index}" data-field="title" type="text" value="${escapeAttr(title)}" aria-label="Track ${track.number} title" style="min-width:0; background:var(--bg-panel); color:var(--text-main); border:1px solid var(--border); border-radius:4px; padding:5px 8px; font-size:calc(12px + var(--font-offset)); font-family:inherit;">
        <input data-track="${index}" data-field="artist" type="text" value="${escapeAttr(artist)}" aria-label="Track ${track.number} artist" style="min-width:0; background:var(--bg-panel); color:var(--text-main); border:1px solid var(--border); border-radius:4px; padding:5px 8px; font-size:calc(12px + var(--font-offset)); font-family:inherit;">
      </div>`;
  }).join("");
  applyScrollbar(content, box);
  applyScrollbar(trackList, box);

  closeOnOutsideClick(overlay, close);
  overlay.querySelector("#cd-meta-close")?.addEventListener("click", close);
  overlay.querySelector("#cd-meta-cancel")?.addEventListener("click", close);

  const forgetBtn = overlay.querySelector<HTMLElement>("#cd-meta-forget");
  if (forgetBtn) {
    withDoubleClickConfirm(
      forgetBtn,
      "Forget cached details and your edits for this disc?",
      async () => {
        try {
          await Promise.resolve(bridge.forgetCdDisc(drive.disc_id));
        } catch (_) {}
        close();
        lookupCd(drive.disc_id, drive.device, true);
        toast("Saved disc info cleared.");
      },
    );
  }

  overlay.querySelector("#cd-meta-save")?.addEventListener("click", () => {
    const title = albumInput.value.trim() || "Audio CD";
    const artist = artistInput.value.trim() || "Unknown Artist";
    const year = yearInput.value.trim();
    const genre = genreInput.value.trim();
    const tracks: Record<string, any> = {};
    trackList.querySelectorAll<HTMLInputElement>("input[data-track]").forEach((input) => {
      const idx = Number(input.dataset.track);
      const track = drive.tracks[idx];
      if (!track) return;
      const key = String(track.number);
      const current = tracks[key] || {
        title: "",
        artist: "",
        duration_ms: track.duration_ms || 0,
      };
      if (input.dataset.field === "title") current.title = input.value.trim();
      if (input.dataset.field === "artist") current.artist = input.value.trim();
      tracks[key] = current;
    });

    const data: CdMetadata = {
      disc_id: drive.disc_id,
      found: true,
      album: title,
      artist,
      album_artist: artist,
      year,
      genre,
      mbid: meta?.mbid || "",
      cover_url: meta?.cover_url || "",
      tracks,
      error: "",
    };
    applyCdMetadata(data);
    bridge.cdSetMeta(JSON.stringify(data));

    if (_unsubSaved) { _unsubSaved(); _unsubSaved = null; }
    _unsubSaved = bridge.onCdMetadataSaved((json: string) => {
      let ok = false;
      try { ok = JSON.parse(json || "{}").ok === true; } catch (_) {}
      toast(ok ? "CD info saved locally." : "Saved for this session only.");
      if (_unsubSaved) { _unsubSaved(); _unsubSaved = null; }
    });

    try {
      const result = bridge.saveCdMetadata(
        drive.disc_id,
        drive.device,
        JSON.stringify(drive.tracks),
        JSON.stringify({ ...data, genre }),
      );
      if (result && typeof (result as any).then === "function") {
        (result as Promise<boolean>).catch(() => {});
      }
    } catch (_) {
      toast("Saved for this session only.");
    }
    // Remove the dialog but keep the save-result listener alive for the toast.
    _overlay?.remove();
    _overlay = null;
  });
}

function escapeAttr(value: string): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
