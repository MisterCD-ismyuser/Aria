// ── Discs settings ──
//
// Backs the Settings → Discs tab. These are defaults only; each rip/burn can
// override them in its own panel. Persistence goes through config.json.

import * as bridge from "../../bridge.js";
import * as config from "../../config.js";

function byId<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

const CHECKBOXES: Array<[string, string, boolean]> = [
  ["settings-cd-auto-folders", "cd_rip_auto_folders", true],
  ["settings-cd-auto-add", "cd_rip_auto_add", true],
  ["settings-cd-verify-rip", "cd_rip_verify", false],
  ["settings-cd-eject-rip", "cd_rip_eject", true],
  ["settings-cd-autoplay", "cd_autoplay", false],
  ["settings-cd-text-read", "cd_text_read", true],
  ["settings-cd-text-write", "cd_text_write", true],
];

const SELECTS: Array<[string, string, string]> = [
  ["settings-cd-rip-format", "cd_rip_format", "flac"],
];

function bindCheckbox(id: string, key: string, fallback: boolean): void {
  const input = byId<HTMLInputElement>(id);
  if (!input) return;
  const populate = () => {
    input.checked = config.get(key, fallback) === true;
  };
  input.addEventListener("change", () => config.set(key, input.checked));
  document.addEventListener("open-settings", populate);
  populate();
}

function bindSelect(id: string, key: string, fallback: string): void {
  const select = byId<HTMLSelectElement>(id);
  if (!select) return;
  const populate = () => {
    select.value = String(config.get(key, fallback));
  };
  select.addEventListener("change", () => config.set(key, select.value));
  document.addEventListener("open-settings", populate);
  populate();
}

for (const [id, key, fallback] of CHECKBOXES) bindCheckbox(id, key, fallback);
for (const [id, key, fallback] of SELECTS) bindSelect(id, key, fallback);

const destination = byId<HTMLInputElement>("settings-cd-rip-destination");
if (destination) {
  const populate = () => {
    destination.value = String(config.get("cd_rip_destination", "") || "");
  };
  destination.addEventListener("change", () => {
    config.set("cd_rip_destination", destination.value.trim());
  });
  document.addEventListener("open-settings", populate);
  populate();
}

const browse = byId<HTMLButtonElement>("settings-cd-rip-browse");
if (browse && destination) {
  browse.addEventListener("click", async () => {
    browse.disabled = true;
    try {
      const picked = await Promise.resolve(bridge.pickFolder());
      const path = String(picked || "");
      if (path) {
        destination.value = path;
        config.set("cd_rip_destination", path);
      }
    } catch (_) {
      // Folder picker cancelled/unavailable; leave the current value.
    } finally {
      browse.disabled = false;
    }
  });
}
