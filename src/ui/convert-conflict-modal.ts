import { closeOnOutsideClick } from "./modal-helpers.js";

export type ConflictAction = "skip" | "overwrite" | "copy";

export interface ConvertConflict {
  index: number;
  source: string;
  dest: string;
  copy_dest: string;
  rel_path: string;
  existing_size: number;
}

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

export function askConvertConflicts(conflicts: ConvertConflict[]): Promise<ConflictAction[] | null> {
  return new Promise((resolve) => {
    if (!conflicts.length) {
      resolve([]);
      return;
    }
    const actions: ConflictAction[] = [];
    let index = 0;
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay convert-conflict-overlay";
    overlay.innerHTML = `
      <div class="modal-box" style="width:620px; max-width:92vw;">
        <div class="modal-header">
          <h3 style="margin:0;"><i class="fas fa-triangle-exclamation" style="color:#f0b35b; margin-right:8px;"></i>Duplicate File</h3>
        </div>
        <div class="modal-content">
          <div id="convert-conflict-count" style="font-size:calc(12px + var(--font-offset)); color:var(--text-muted); margin-bottom:8px;"></div>
          <div class="cd-burn-field"><span>Source</span><div id="convert-conflict-source" class="convert-conflict-path"></div></div>
          <div class="cd-burn-field"><span>Existing destination</span><div id="convert-conflict-dest" class="convert-conflict-path"></div></div>
          <div class="cd-burn-field"><span>Create copy as</span><div id="convert-conflict-copy" class="convert-conflict-path"></div></div>
          <label class="cd-backup-check" style="margin-top:10px;">
            <input type="checkbox" id="convert-conflict-all">
            <span>Do this action for all conflicts</span>
          </label>
          <div class="cd-burn-actions" style="justify-content:space-between; margin-top:14px;">
            <button class="btn" id="convert-conflict-cancel">Cancel Conversion</button>
            <div style="display:flex; gap:8px;">
              <button class="btn" id="convert-conflict-skip">Skip</button>
              <button class="btn" id="convert-conflict-copy-btn"><i class="fas fa-copy"></i> Create Copy</button>
              <button class="btn btn-primary" id="convert-conflict-overwrite"><i class="fas fa-arrow-down"></i> Overwrite</button>
            </div>
          </div>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    closeOnOutsideClick(overlay, () => {});

    const countEl = overlay.querySelector<HTMLElement>("#convert-conflict-count")!;
    const sourceEl = overlay.querySelector<HTMLElement>("#convert-conflict-source")!;
    const destEl = overlay.querySelector<HTMLElement>("#convert-conflict-dest")!;
    const copyEl = overlay.querySelector<HTMLElement>("#convert-conflict-copy")!;
    const allEl = overlay.querySelector<HTMLInputElement>("#convert-conflict-all")!;

    const finish = (result: ConflictAction[] | null): void => {
      overlay.remove();
      resolve(result);
    };
    const show = (): void => {
      if (index >= conflicts.length) {
        finish(actions);
        return;
      }
      const conflict = conflicts[index];
      countEl.textContent = `Conflict ${index + 1} of ${conflicts.length}`;
      sourceEl.textContent = conflict.source;
      destEl.textContent = `${conflict.dest} (${fmtBytes(Number(conflict.existing_size) || 0)})`;
      copyEl.textContent = conflict.copy_dest || "—";
      allEl.checked = false;
    };
    const choose = (action: ConflictAction): void => {
      if (allEl.checked) {
        while (actions.length < conflicts.length) actions.push(action);
        finish(actions);
        return;
      }
      actions.push(action);
      index += 1;
      show();
    };

    overlay.querySelector("#convert-conflict-skip")?.addEventListener("click", () => choose("skip"));
    overlay.querySelector("#convert-conflict-copy-btn")?.addEventListener("click", () => choose("copy"));
    overlay.querySelector("#convert-conflict-overwrite")?.addEventListener("click", () => choose("overwrite"));
    overlay.querySelector("#convert-conflict-cancel")?.addEventListener("click", () => finish(null));
    show();
  });
}
