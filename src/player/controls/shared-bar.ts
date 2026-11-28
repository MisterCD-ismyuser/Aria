// ── Shared Player Bar Utilities ──
//
// Common functions used by both music-bar and audiobook-bar.

export function fillVolumeSlider(el: HTMLInputElement, value: number): void {
    // Set a --fill CSS var; the gradient itself is a static rule that resolves
    // var(--accent)/var(--bg-dark) at paint time, avoiding a getComputedStyle
    // read on every input event (which caused drag lag).
    el.style.setProperty('--fill', `${Math.max(0, Math.min(1, value)) * 100}%`);
}

export function fmt(ms: number): string {
    if (isNaN(ms) || !ms) return "00:00";
    const totalSec = Math.max(0, ms / 1000);
    const m = Math.floor(totalSec / 60);
    const sc = Math.floor(totalSec % 60);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(m)}:${pad(sc)}`;
}

const _lastVolume = { value: 0.5 };

export function toggleMute(service: { setVolume: (v: number) => void }, currentVolume: number): void {
    if (currentVolume > 0) {
        _lastVolume.value = currentVolume;
        service.setVolume(0);
    } else {
        service.setVolume(_lastVolume.value || 0.5);
    }
}

export function getLastVolume(): number {
    return _lastVolume.value;
}

export function setLastVolume(v: number): void {
    _lastVolume.value = v;
}

// ── Speed Dropdown ──
// Custom app-themed speed picker replacing the native <select> (Qt WebEngine
// dismisses native select popups on mouse-up). Menu stays open until the user
// actually picks an option, clicks outside, or presses Escape.

export interface SpeedDropdownHandle {
  update: (v: number) => void;
  setVisible: (show: boolean) => void;
  destroy: () => void;
}

function fmtSpeed(v: number): string {
  return `${v}x`;
}

export function mountSpeedDropdown(
  host: HTMLElement,
  opts: { options: number[]; getSpeed: () => number; setSpeed: (v: number) => void }
): SpeedDropdownHandle {
  let wrapper = host.querySelector<HTMLElement>("#gpb-speed-dd");
  if (!wrapper) {
    wrapper = document.createElement("div");
    wrapper.className = "speed-dd";
    wrapper.id = "gpb-speed-dd";
    host.appendChild(wrapper);
  }
  wrapper.innerHTML = `
    <button class="speed-dd-btn" type="button" id="gpb-speed-btn" title="Playback speed"></button>
    <div class="speed-dd-menu" id="gpb-speed-menu" hidden>
      ${opts.options.map(v => `<button type="button" class="speed-dd-opt" data-speed="${v}">${fmtSpeed(v)}</button>`).join("")}
    </div>
  `;

  const btn = wrapper.querySelector<HTMLButtonElement>(".speed-dd-btn")!;
  const menu = wrapper.querySelector<HTMLElement>(".speed-dd-menu")!;
  let open = false;
  let mouseDownOutside = false;
  // The player controls footer isolates its own stacking context, so the menu
  // is otherwise hidden behind the lyrics panel. Raise the footer's z-index
  // only while the menu is open so it overlays the panel.
  const barCtl = wrapper.closest(".player-controls") as HTMLElement | null;
  const setOpenClass = (isOpen: boolean) => {
    if (barCtl) barCtl.classList.toggle("speed-dd-open", isOpen);
  };

  const setLabel = (v: number) => { btn.textContent = fmtSpeed(v); };
  setLabel(opts.getSpeed());

  const close = () => {
    open = false;
    menu.hidden = true;
    setOpenClass(false);
  };

  const onDocMouseDown = (e: MouseEvent) => {
    mouseDownOutside = !wrapper.contains(e.target as Node);
  };
  const onDocClick = (e: MouseEvent) => {
    if (open && mouseDownOutside && !wrapper.contains(e.target as Node)) {
      close();
    }
  };
  const onDocKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && open) close();
  };

  document.addEventListener("mousedown", onDocMouseDown);
  document.addEventListener("click", onDocClick);
  document.addEventListener("keydown", onDocKey);

  btn.addEventListener("click", () => {
    open = !open;
    menu.hidden = !open;
    setOpenClass(open);
  });

  menu.querySelectorAll<HTMLButtonElement>(".speed-dd-opt").forEach(opt => {
    opt.addEventListener("click", () => {
      const v = parseFloat(opt.dataset.speed || "1");
      opts.setSpeed(v);
      setLabel(v);
      close();
    });
  });

  return {
    update: (v: number) => setLabel(v),
    setVisible: (show: boolean) => { wrapper.style.display = show ? "" : "none"; },
    destroy: () => {
      document.removeEventListener("mousedown", onDocMouseDown);
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onDocKey);
      setOpenClass(false);
    },
  };
}
