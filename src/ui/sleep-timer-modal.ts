import * as bridge from '../../bridge.js';
import * as config from '../../config.js';
import { fillVolumeSlider } from '../player/controls/shared-bar.js';
import { closeOnOutsideClick } from './modal-helpers.js';

type Kind = 'sleep' | 'wake';
type Mode = 'at' | 'in';

interface Alarm {
  id: string;
  kind: 'at' | 'in';
  name?: string;
  target?: string;
  remaining_ms?: number;
  armed_at?: number;
  fade_ms: number;
  days: number[];
  volume?: number;
  source_type?: string;
  source_data?: string;
  resume_music?: boolean;
  loop?: boolean;
  armed: boolean;
}

// Display order Sun..Sat, mapped to ISO weekday numbers (1=Mon..7=Sun)
const DAYS: { iso: number; label: string }[] = [
  { iso: 7, label: 'Sun' },
  { iso: 1, label: 'Mon' },
  { iso: 2, label: 'Tue' },
  { iso: 3, label: 'Wed' },
  { iso: 4, label: 'Thu' },
  { iso: 5, label: 'Fri' },
  { iso: 6, label: 'Sat' },
];

let _modal: HTMLElement | null = null;
let _activeTab: Kind = 'sleep';
let _mode: Mode = 'at';
let _alarms: { sleep: Alarm[]; wake: Alarm[] } = { sleep: [], wake: [] };
let _deleteTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
let _nextId = 1;
let _timeValue = '23:00';
let _previewActive = false;
let _editingId: string | null = null;
let _editingAlarm: Alarm | null = null;

function ensureModal(): HTMLElement {
  if (_modal) return _modal;
  _modal = document.createElement('div');
  _modal.id = 'sleep-timer-modal';
  _modal.innerHTML = `
    <div class="stm-backdrop" style="position:fixed; inset:0; background:rgba(0,0,0,0.5); z-index:200; display:flex; align-items:center; justify-content:center;">
      <div class="stm-panel" style="background:var(--bg-panel); border:1px solid var(--border); border-radius:12px; width:460px; height:82vh; overflow-y:auto; display:flex; flex-direction:column; box-shadow:0 8px 32px rgba(0,0,0,0.4);">
        <div style="display:flex; align-items:center; justify-content:space-between; padding:16px 20px 12px; border-bottom:1px solid var(--border);">
          <span style="display:inline-flex; align-items:center; gap:8px; font-size:calc(16px + var(--font-offset)); font-weight:600; color:var(--text-main);"><i class="fas fa-clock"></i>Sleep &amp; Wake</span>
          <button id="stm-close" class="icon-btn" title="Close"><i class="fas fa-times"></i></button>
        </div>
        <div style="display:flex; gap:0; border-bottom:1px solid var(--border);">
          <button class="settings-tab active" data-stm-tab="sleep">Sleep</button>
          <button class="settings-tab" data-stm-tab="wake">Wake</button>
        </div>
        <div id="stm-tab-content" style="padding:16px 20px; flex:1 0 auto; display:flex; flex-direction:column;"></div>
      </div>
    </div>
  `;
  document.body.appendChild(_modal);

  const backdrop = _modal.querySelector('.stm-backdrop') as HTMLElement;
  if (backdrop) closeOnOutsideClick(backdrop, closeModal);
  _modal.querySelector('#stm-close')?.addEventListener('click', closeModal);

  // Apply the app-wide custom scrollbar to the scrollable panel
  const panel = _modal.querySelector('.stm-panel') as HTMLElement;
  if (panel) {
    import('./scrollbar.js').then(m => m.applyScrollbar(panel));
  }

  _modal.querySelectorAll<HTMLElement>('[data-stm-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      _activeTab = (btn.dataset.stmTab as Kind) || 'sleep';
      _mode = 'at';
      _timeValue = _activeTab === 'wake' ? '07:00' : '23:00';
      renderTab();
    });
  });

  bridge.onAlarmsChanged(() => refresh());
  bridge.onWakeFired(() => {}); // popup is separate; keep alarm list fresh via alarms_changed
  return _modal;
}

function renderTab(): void {
  if (!_modal) return;
  _editingId = null;
  _editingAlarm = null;
  _modal.querySelectorAll<HTMLElement>('[data-stm-tab]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.stmTab === _activeTab);
  });
  const content = _modal.querySelector('#stm-tab-content');
  if (!content) return;
  content.innerHTML = `
    <div id="stm-cards"></div>
    <div id="stm-config" style="flex:1 0 auto; display:flex; flex-direction:column;"></div>
  `;
  renderCards();
  renderConfig();
}

function renderCards(): void {
  if (!_modal) return;
  const cardsEl = _modal.querySelector('#stm-cards');
  if (!cardsEl) return;
  const entries = _alarms[_activeTab];

  if (entries.length) {
    cardsEl.innerHTML = `
      <div class="theme-grid" style="margin-bottom:12px; min-height:80px;">
        ${entries.map(a => buildCard(a)).join('')}
      </div>
    `;
  } else {
    const icon = _activeTab === 'wake' ? 'fa-bell' : 'fa-moon';
    // An invisible card (with wrapping stats text) reserves exactly the height
    // a real card occupies, so the empty state lines up with a 1-card grid.
    cardsEl.innerHTML = `
      <div class="theme-grid" style="margin-bottom:12px; position:relative;">
        <div class="theme-swatch stm-swatch" style="visibility:hidden; cursor:pointer; position:relative; padding-bottom:28px;">
          <div style="font-size:calc(20px + var(--font-offset)); color:var(--text-muted); margin-bottom:2px;">
            <i class="fas ${icon}"></i>
          </div>
          <div class="theme-swatch-label">00:00</div>
          <div style="font-size:calc(10px + var(--font-offset)); color:var(--text-muted);">Mon-Fri · 5s fade · 60% · Radio · resume</div>
        </div>
        <div style="position:absolute; inset:0; display:flex; align-items:center; justify-content:center; color:var(--text-muted); font-size:calc(12px + var(--font-offset)); text-align:center; padding:0 16px;">
          No ${_activeTab} alarms yet. Configure below and click Save.
        </div>
      </div>
    `;
  }
  wireCards();
}

function buildCard(a: Alarm): string {
  const icon = a.kind === 'at' ? (_activeTab === 'wake' ? 'fa-bell' : 'fa-moon') : 'fa-hourglass-half';
  const label = a.name || (a.kind === 'at' ? fmtTimeDisplay(a.target || '00:00') : fmtDuration(a.remaining_ms || 0));
  const subtitle = buildSummary(a);
  return `
    <div class="theme-swatch stm-swatch ${a.armed ? 'active' : ''}" data-stm-id="${a.id}" style="cursor:pointer; position:relative; padding-bottom:28px;">
      <div style="position:absolute; top:4px; right:4px;">
        <button class="stm-edit-btn" data-stm-edit="${a.id}" title="Edit"
          style="background:none; border:none; color:var(--text-muted); cursor:pointer; font-size:11px; padding:2px 4px; border-radius:3px; opacity:0.6; line-height:1;">
          <i class="fas fa-pen"></i>
        </button>
      </div>
      <div style="position:absolute; bottom:6px; right:6px;">
        <button class="stm-delete-btn" data-stm-delete="${a.id}" title="Delete"
          style="background:none; border:none; color:var(--text-muted); cursor:pointer; font-size:11px; padding:2px 4px; border-radius:3px; opacity:0.6; line-height:1;">
          <i class="fas fa-trash"></i>
        </button>
      </div>
      <div style="font-size:calc(20px + var(--font-offset)); color:var(--text-main); margin-bottom:2px;">
        <i class="fas ${icon}"></i>
      </div>
      <div class="theme-swatch-label">${esc(label)}</div>
      <div style="font-size:calc(10px + var(--font-offset)); color:var(--text-muted);">${esc(subtitle)}</div>
    </div>
  `;
}

function buildSummary(a: Alarm): string {
  const parts: string[] = [];
  if (a.kind === 'at') {
    parts.push(daysSummary(a.days));
    if (a.fade_ms > 0) parts.push(`${a.fade_ms / 1000}s fade`);
    else parts.push('instant');
  } else {
    if (a.fade_ms > 0) parts.push(`${a.fade_ms / 1000}s fade`);
    else parts.push('instant');
  }
  if (_activeTab === 'wake') {
    parts.push(`${Math.round((a.volume ?? 0.5) * 100)}%`);
    parts.push(a.source_type === 'radio' ? 'Radio' : a.source_type === 'song' ? 'Song' : 'Queue');
    if (a.resume_music) parts.push('resume');
  }
  return parts.join(' · ');
}

function daysSummary(days: number[]): string {
  if (!days.length) return 'One-time';
  if (days.length === 7) return 'Every day';
  const order = [7, 1, 2, 3, 4, 5, 6];
  const labels: Record<number, string> = { 7: 'Sun', 1: 'Mon', 2: 'Tue', 3: 'Wed', 4: 'Thu', 5: 'Fri', 6: 'Sat' };
  return order.filter(d => days.includes(d)).map(d => labels[d]).join(',');
}

function fmtDuration(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60000));
  return `${mins}m`;
}

function renderConfig(): void {
  if (!_modal) return;
  const configEl = _modal.querySelector('#stm-config');
  if (!configEl) return;
  const daysDimmed = _mode === 'in' ? 'opacity:0.4; pointer-events:none;' : '';
  configEl.innerHTML = `
    <div class="custom-theme-panel" style="flex:1; display:flex; flex-direction:column;">
      <div class="custom-theme-row">
        <span class="custom-theme-label">Name</span>
        <input type="text" id="stm-name" placeholder="Optional - Defaults to the selected time" style="flex:1; padding:4px 6px; border:1px solid var(--border); border-radius:4px; background:var(--bg-dark); color:var(--text-main); font-size:calc(12px + var(--font-offset));">
      </div>
      <div class="custom-theme-row">
        <span class="custom-theme-label">Mode</span>
        <div style="display:flex; flex-direction:column; gap:2px;">
          <label style="display:flex; align-items:center; gap:6px; cursor:pointer; font-size:calc(12px + var(--font-offset)); color:var(--text-main);">
            <input type="radio" name="stm-mode" value="at" ${_mode === 'at' ? 'checked' : ''}> Time
          </label>
          <label style="display:flex; align-items:center; gap:6px; cursor:pointer; font-size:calc(12px + var(--font-offset)); color:var(--text-main);">
            <input type="radio" name="stm-mode" value="in" ${_mode === 'in' ? 'checked' : ''}> Timer
          </label>
        </div>
      </div>
      ${_mode === 'at' ? renderTimeInputRow() : renderAmountRow()}
      <div class="custom-theme-row" id="stm-days-row" style="${daysDimmed}">
        <span class="custom-theme-label">Days</span>
        <div style="display:flex; gap:4px; flex-wrap:wrap;">
          ${DAYS.map(d => `<button class="stm-day" data-day="${d.iso}" title="${dayFullName(d.iso)}" style="width:34px; height:34px; border-radius:50%; border:1px solid var(--border); background:var(--bg-dark); color:var(--text-muted); cursor:pointer; font-size:calc(10px + var(--font-offset));">${d.label}</button>`).join('')}
        </div>
      </div>
      <div class="custom-theme-row">
        <span class="custom-theme-label">Fade</span>
        <input type="number" id="stm-fade" min="0" max="600" value="${_activeTab === 'wake' ? 0 : 5}" style="width:60px; padding:4px 6px; border:1px solid var(--border); border-radius:4px; background:var(--bg-dark); color:var(--text-main); font-size:calc(12px + var(--font-offset));">
        <span style="font-size:calc(12px + var(--font-offset)); color:var(--text-muted);">sec</span>
      </div>
      ${_activeTab === 'wake' ? renderWakeExtra() : ''}
      <div style="border-top:1px solid var(--border); padding-top:10px; margin-top:auto;">
        <button id="stm-save" class="btn btn-primary" style="width:100%; padding:6px; font-size:calc(12px + var(--font-offset));">${_editingId ? 'Save Changes' : 'Save ' + (_activeTab === 'wake' ? 'Wake' : 'Sleep')}</button>
      </div>
    </div>
  `;
  wireConfig();
}

function renderTimeInputRow(): string {
  return `
    <div class="custom-theme-row">
      <span class="custom-theme-label">Time</span>
      <div style="position:relative;">
        <button id="stm-time-btn" type="button" title="Pick time"
          style="padding:4px 10px; border:1px solid var(--border); border-radius:4px; background:var(--bg-dark); color:var(--text-main); cursor:pointer; font-size:calc(13px + var(--font-offset));">
          ${fmtTimeDisplay(_timeValue)}
        </button>
        <div id="stm-time-popup" class="custom-theme-panel" style="display:none; position:absolute; top:calc(100% + 4px); left:0; z-index:20;">
          <div class="stm-tp-cols">
            <div class="stm-tp-col" id="stm-tp-hours"></div>
            <div class="stm-tp-col" id="stm-tp-minutes"></div>
            <div class="stm-tp-col" id="stm-tp-meridiem"></div>
          </div>
          <div style="display:flex; gap:6px; justify-content:flex-end; padding-top:8px; margin-top:6px; border-top:1px solid var(--border);">
            <button id="stm-time-cancel" class="btn" style="padding:4px 10px; font-size:calc(12px + var(--font-offset));">Cancel</button>
            <button id="stm-time-ok" class="btn btn-primary" style="padding:4px 10px; font-size:calc(12px + var(--font-offset));">OK</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

const TP_ITEM = 40;

// Convert a 24h "HH:MM" string to a 12h display like "07:45 AM".
function fmtTimeDisplay(hhmm: string): string {
  const [h, mm] = hhmm.split(':').map(Number);
  const h12 = h % 12 || 12;
  const merid = h >= 12 ? 'PM' : 'AM';
  return `${String(h12).padStart(2, '0')}:${String(mm || 0).padStart(2, '0')} ${merid}`;
}

function makeDragScroll(el: HTMLElement): void {
  let dragging = false, startY = 0, startTop = 0;
  el.addEventListener('mousedown', (e) => {
    dragging = true;
    startY = e.clientY;
    startTop = el.scrollTop;
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    el.scrollTop = startTop - (e.clientY - startY);
  });
  document.addEventListener('mouseup', () => { dragging = false; });
}

// One wheel notch = exactly one item, regardless of the OS scroll delta.
function makeWheelStep(el: HTMLElement): void {
  el.addEventListener('wheel', (e) => {
    e.preventDefault();
    const dir = e.deltaY > 0 ? 1 : -1;
    const max = el.scrollHeight - el.clientHeight;
    el.scrollTop = Math.max(0, Math.min(max, el.scrollTop + dir * TP_ITEM));
  }, { passive: false });
}

function wireTimePicker(): void {
  if (!_modal) return;
  const btn = _modal.querySelector('#stm-time-btn') as HTMLElement;
  const popup = _modal.querySelector('#stm-time-popup') as HTMLElement;
  if (!btn || !popup) return;
  const hoursCol = popup.querySelector('#stm-tp-hours') as HTMLElement;
  const minsCol = popup.querySelector('#stm-tp-minutes') as HTMLElement;
  const merCol = popup.querySelector('#stm-tp-meridiem') as HTMLElement;

  const build = (el: HTMLElement, values: string[], start: number) => {
    el.innerHTML = values.map((v, i) => `<div class="stm-tp-item" data-i="${i}">${v}</div>`).join('');
    el.scrollTop = start * TP_ITEM;
  };
  const colIdx = (el: HTMLElement) => Math.max(0, Math.round(el.scrollTop / TP_ITEM));

  const paintActive = () => {
    [hoursCol, minsCol, merCol].forEach(el => {
      const idx = colIdx(el);
      el.querySelectorAll<HTMLElement>('.stm-tp-item').forEach(item => {
        item.classList.toggle('active', Number(item.dataset.i) === idx);
      });
    });
  };

  const commit = () => {
    const h12 = colIdx(hoursCol) + 1;
    const m = colIdx(minsCol);
    const pm = colIdx(merCol) === 1;
    const h24 = pm ? (h12 === 12 ? 12 : h12 + 12) : (h12 === 12 ? 0 : h12);
    _timeValue = `${String(h24).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    btn.textContent = fmtTimeDisplay(_timeValue);
  };

  let debounce: ReturnType<typeof setTimeout> | null = null;
  const sync = () => { paintActive(); commit(); };
  const onScroll = () => { if (debounce) clearTimeout(debounce); debounce = setTimeout(sync, 80); };

  [hoursCol, minsCol, merCol].forEach(el => {
    el.addEventListener('scroll', onScroll);
    makeDragScroll(el);
    makeWheelStep(el);
  });

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const [h, mm] = _timeValue.split(':').map(Number);
    const h12 = h % 12 || 12;
    const pm = h >= 12;
    build(hoursCol, Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0')), h12 - 1);
    build(minsCol, Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0')), mm);
    build(merCol, ['AM', 'PM'], pm ? 1 : 0);
    paintActive();
    popup.style.display = 'block';
  });

  popup.querySelector('#stm-time-ok')?.addEventListener('click', (e) => {
    e.stopPropagation();
    sync();
    popup.style.display = 'none';
  });
  popup.querySelector('#stm-time-cancel')?.addEventListener('click', (e) => {
    e.stopPropagation();
    popup.style.display = 'none';
  });
}

function renderAmountRow(): string {
  return `
    <div class="custom-theme-row">
      <span class="custom-theme-label">Amount</span>
      <input type="number" id="stm-amount" min="1" max="1440" value="30" style="width:60px; padding:4px 6px; border:1px solid var(--border); border-radius:4px; background:var(--bg-dark); color:var(--text-main); font-size:calc(12px + var(--font-offset));">
      <span style="font-size:calc(12px + var(--font-offset)); color:var(--text-muted);">minutes</span>
    </div>
  `;
}

function renderWakeExtra(): string {
  return `
    <div class="custom-theme-row">
      <span class="custom-theme-label">Volume</span>
      <input type="range" id="stm-volume" class="volume-slider" min="0" max="100" value="50" style="flex:1;">
      <span id="stm-vol-label" style="font-size:calc(12px + var(--font-offset)); color:var(--text-muted); min-width:30px;">50%</span>
    </div>
    <div class="custom-theme-row">
      <span class="custom-theme-label">Loop</span>
      <label style="display:flex; align-items:center; gap:6px; cursor:pointer; font-size:calc(12px + var(--font-offset)); color:var(--text-main);">
        <input type="checkbox" id="stm-loop"> Only applies to Custom song
      </label>
    </div>
    <div class="custom-theme-row">
      <span class="custom-theme-label">Preview</span>
      <button id="stm-preview-btn" type="button" class="btn"
        style="padding:4px 10px; font-size:calc(12px + var(--font-offset)); display:inline-flex; align-items:center; gap:6px;">
        <i id="stm-preview-icon" class="fas fa-play"></i><span id="stm-preview-label">Preview</span>
      </button>
    </div>
    <div class="custom-theme-row">
      <span class="custom-theme-label">Source</span>
      <div style="display:flex; flex-direction:column; gap:4px; flex:1;">
        <label style="display:flex; align-items:center; gap:6px; cursor:pointer; font-size:calc(12px + var(--font-offset)); color:var(--text-main);">
          <input type="radio" name="stm-source" value="queue" checked> Resume queue
        </label>
        <label style="display:flex; align-items:center; gap:6px; cursor:pointer; font-size:calc(12px + var(--font-offset)); color:var(--text-main);">
          <input type="radio" name="stm-source" value="radio"> Radio station
        </label>
        <select id="stm-radio" style="display:none; margin-left:22px; padding:4px 6px; border:1px solid var(--border); border-radius:4px; background:var(--bg-dark); color:var(--text-main); font-size:calc(12px + var(--font-offset));">
          <option value="">Select station...</option>
        </select>
        <label style="display:flex; align-items:center; gap:6px; cursor:pointer; font-size:calc(12px + var(--font-offset)); color:var(--text-main);">
          <input type="radio" name="stm-source" value="song"> Custom song
        </label>
        <div id="stm-song-search-row" style="display:none; margin-left:22px; width:calc(100% - 22px); align-items:center; gap:6px;">
          <input type="text" id="stm-song-search" placeholder="Search library..." style="flex:1; min-width:0; padding:4px 6px; border:1px solid var(--border); border-radius:4px; background:var(--bg-dark); color:var(--text-main); font-size:calc(12px + var(--font-offset));">
          <button id="stm-song-browse" type="button" class="btn" style="padding:4px 10px; font-size:calc(12px + var(--font-offset)); white-space:nowrap;">Browse...</button>
        </div>
        <div id="stm-song-results" style="display:none; margin-left:22px; border:1px solid var(--border); border-radius:4px; background:var(--bg-dark); max-height:132px; overflow-y:auto;"></div>
        <div id="stm-song-selected" style="display:none; margin-left:22px; font-size:calc(11px + var(--font-offset)); color:var(--accent);"></div>
      </div>
    </div>
    <div class="custom-theme-row" id="stm-resume-row" style="display:none;">
      <span class="custom-theme-label">Resume</span>
      <label style="display:flex; align-items:center; gap:6px; cursor:pointer; font-size:calc(12px + var(--font-offset)); color:var(--text-main);">
        <input type="checkbox" id="stm-resume"> Resume music after dismiss
      </label>
    </div>
  `;
}

function wireConfig(): void {
  if (!_modal) return;

  // Mode radio: Time / Timer. Selecting Timer dims + clears the days section.
  _modal.querySelectorAll<HTMLInputElement>('input[name="stm-mode"]').forEach(radio => {
    radio.addEventListener('change', () => {
      _mode = radio.value === 'in' ? 'in' : 'at';
      renderConfig();
    });
  });

  // Days toggles (only enabled in "Time" mode)
  _modal.querySelectorAll<HTMLElement>('.stm-day').forEach(btn => {
    btn.addEventListener('click', () => {
      btn.classList.toggle('active');
    });
  });

  // Custom themed time picker (Time mode only)
  if (_mode === 'at') wireTimePicker();

  if (_activeTab === 'wake') {
    const volSlider = _modal.querySelector('#stm-volume') as HTMLInputElement;
    const volLabel = _modal.querySelector('#stm-vol-label');
    if (volSlider && volLabel) {
      const paint = () => fillVolumeSlider(volSlider, (parseInt(volSlider.value) || 0) / 100);
      paint();
      volSlider.addEventListener('input', () => {
        volLabel.textContent = volSlider.value + '%';
        paint();
        if (_previewActive) {
          bridge.setWakePreviewVolume((parseInt(volSlider.value) || 0) / 100);
        }
      });
    }
    _modal.querySelectorAll<HTMLInputElement>('input[name="stm-source"]').forEach(radio => {
      radio.addEventListener('change', () => {
        const rs = _modal!.querySelector('#stm-radio') as HTMLElement;
        const sw = _modal!.querySelector('#stm-song-search-row') as HTMLElement;
        const results = _modal!.querySelector('#stm-song-results') as HTMLElement;
        const selected = _modal!.querySelector('#stm-song-selected') as HTMLElement;
        const songInput = _modal!.querySelector('#stm-song-search') as any;
        const rr = _modal!.querySelector('#stm-resume-row') as HTMLElement;
        const resume = _modal!.querySelector('#stm-resume') as HTMLInputElement;
        if (rs) rs.style.display = radio.value === 'radio' ? 'block' : 'none';
        if (sw) sw.style.display = radio.value === 'song' ? 'flex' : 'none';
        // Close the song results dropdown when leaving the custom-song source.
        if (radio.value === 'song') {
          if (selected && songInput?._selectedPath?.()) selected.style.display = 'block';
        } else {
          if (results) results.style.display = 'none';
          if (selected) selected.style.display = 'none';
        }
        // "Resume music after dismiss" only applies to the custom-song source
        if (rr) rr.style.display = radio.value === 'song' ? 'flex' : 'none';
        if (resume && radio.value !== 'song') resume.checked = false;
        updatePreviewBtn();
      });
    });
    const radioSel = _modal.querySelector('#stm-radio') as HTMLSelectElement;
    if (radioSel) radioSel.addEventListener('change', updatePreviewBtn);
    wirePreviewBtn();
    loadRadioFavorites();
    wireSongSearch();
    // Apply the custom scrollbar to the song-results dropdown
    const results = _modal.querySelector('#stm-song-results') as HTMLElement;
    if (results) {
      import('./scrollbar.js').then(m => m.applyScrollbar(results));
    }
  }

  _modal.querySelector('#stm-save')?.addEventListener('click', saveAlarm);

  // Populate the form when editing an existing alarm (after all wiring).
  applyEditingAlarm();
}

function currentSource(): { type: string; data: string } {
  const srcRadio = _modal?.querySelector<HTMLInputElement>('input[name="stm-source"]:checked');
  const type = srcRadio?.value || 'queue';
  let data = '';
  if (type === 'radio') data = (_modal!.querySelector('#stm-radio') as HTMLSelectElement)?.value || '';
  if (type === 'song') {
    const input = _modal!.querySelector('#stm-song-search') as any;
    data = input?._selectedPath ? input._selectedPath() : '';
  }
  return { type, data };
}

function updatePreviewBtn(): void {
  if (!_modal) return;
  const btn = _modal.querySelector('#stm-preview-btn') as HTMLButtonElement;
  if (!btn) return;
  const { type, data } = currentSource();
  const ok = type === 'queue' ? true : !!data;
  btn.disabled = !ok;
  btn.style.opacity = ok ? '' : '0.5';
  const icon = btn.querySelector('#stm-preview-icon');
  const label = btn.querySelector('#stm-preview-label');
  if (icon) icon.className = _previewActive ? 'fas fa-stop' : 'fas fa-play';
  if (label) label.textContent = _previewActive ? 'Stop' : 'Preview';
}

function wirePreviewBtn(): void {
  if (!_modal) return;
  const btn = _modal.querySelector('#stm-preview-btn') as HTMLButtonElement;
  if (!btn) return;
  updatePreviewBtn();
  btn.addEventListener('click', () => {
    if (_previewActive) {
      stopPreview();
      updatePreviewBtn();
      return;
    }
    const { type, data } = currentSource();
    if (type !== 'queue' && !data) return; // song/radio need a selection
    const vol = (parseInt((_modal!.querySelector('#stm-volume') as HTMLInputElement)?.value || '50') || 50) / 100;
    const fade = (parseInt((_modal!.querySelector('#stm-fade') as HTMLInputElement)?.value || '0') || 0) * 1000;
    const loop = type === 'song' && !!(_modal!.querySelector('#stm-loop') as HTMLInputElement)?.checked;
    bridge.previewWake(type, data, vol, fade, loop);
    _previewActive = true;
    updatePreviewBtn();
  });
}

function stopPreview(): void {
  if (!_previewActive) return;
  bridge.stopWakePreview();
  _previewActive = false;
}

function loadAlarmIntoForm(a: Alarm): void {
  _editingId = a.id;
  _editingAlarm = a;
  _mode = a.kind;
  if (a.kind === 'at') _timeValue = a.target || _timeValue;
  renderConfig();
  const cfg = _modal?.querySelector('#stm-config') as HTMLElement;
  cfg?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function applyEditingAlarm(): void {
  const a = _editingAlarm;
  if (!a || !_modal) return;
  const nameInput = _modal.querySelector('#stm-name') as HTMLInputElement;
  if (nameInput) nameInput.value = a.name || '';
  const fadeInput = _modal.querySelector('#stm-fade') as HTMLInputElement;
  if (fadeInput) fadeInput.value = String((a.fade_ms || 0) / 1000);
  if (_mode === 'at') {
    const timeBtn = _modal.querySelector('#stm-time-btn') as HTMLElement;
    if (timeBtn) timeBtn.textContent = fmtTimeDisplay(_timeValue);
    _modal.querySelectorAll<HTMLElement>('.stm-day').forEach(b => {
      const iso = parseInt(b.dataset.day || '0');
      b.classList.toggle('active', (a.days || []).includes(iso));
    });
  } else {
    const amt = _modal.querySelector('#stm-amount') as HTMLInputElement;
    if (amt) amt.value = String(Math.max(1, Math.round((a.remaining_ms || 0) / 60000)));
  }
  if (_activeTab === 'wake') {
    const vol = _modal.querySelector('#stm-volume') as HTMLInputElement;
    if (vol) {
      vol.value = String(Math.round((a.volume ?? 0.5) * 100));
      const label = _modal.querySelector('#stm-vol-label') as HTMLElement;
      if (label) label.textContent = vol.value + '%';
      fillVolumeSlider(vol, (parseInt(vol.value) || 0) / 100);
    }
    const stype = a.source_type || 'queue';
    _modal.querySelectorAll<HTMLInputElement>('input[name="stm-source"]').forEach(r => {
      r.checked = r.value === stype;
    });
    const rs = _modal.querySelector('#stm-radio') as HTMLElement;
    const sw = _modal.querySelector('#stm-song-search-row') as HTMLElement;
    if (rs) rs.style.display = stype === 'radio' ? 'block' : 'none';
    if (sw) sw.style.display = stype === 'song' ? 'flex' : 'none';
    if (stype === 'radio') {
      const sel = _modal.querySelector('#stm-radio') as HTMLSelectElement;
      if (sel) sel.value = a.source_data || '';
    }
    if (stype === 'song') {
      const input = _modal.querySelector('#stm-song-search') as any;
      const sel = _modal.querySelector('#stm-song-selected') as HTMLElement;
      if (input) {
        if (typeof input._setSelectedPath === 'function') {
          input._setSelectedPath(a.source_data || '');
        }
        input.value = '';
      }
      if (sel) {
        const base = (a.source_data || '').split('/').pop() || a.source_data || '';
        sel.style.display = 'block';
        sel.textContent = base;
      }
    }
    const rr = _modal.querySelector('#stm-resume-row') as HTMLElement;
    if (rr) rr.style.display = stype === 'song' ? 'flex' : 'none';
    const resume = _modal.querySelector('#stm-resume') as HTMLInputElement;
    if (resume) resume.checked = !!a.resume_music;
    const loopEl = _modal.querySelector('#stm-loop') as HTMLInputElement;
    if (loopEl) loopEl.checked = !!a.loop;
  }
  updatePreviewBtn();
  _editingAlarm = null;
}

function wireSongSearch(): void {
  if (!_modal) return;
  let selectedPath = '';
  const input = _modal.querySelector('#stm-song-search') as HTMLInputElement;
  const results = _modal.querySelector('#stm-song-results') as HTMLElement;
  const selected = _modal.querySelector('#stm-song-selected') as HTMLElement;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  if (!input || !results) return;
  const browse = _modal.querySelector('#stm-song-browse') as HTMLButtonElement;
  if (browse) {
    browse.addEventListener('click', () => {
      try {
        const path = bridge.pickWakeSound();
        if (!path) return;
        selectedPath = path;
        if (selected) {
          selected.style.display = 'block';
          selected.textContent = path.split(/[\\/]/).pop() || path;
        }
        results.style.display = 'none';
        input.value = '';
        updatePreviewBtn();
      } catch (_) {}
    });
  }
  input.addEventListener('input', () => {
    if (debounce) clearTimeout(debounce);
    const q = input.value.trim();
    if (q.length < 2) { results.style.display = 'none'; return; }
    debounce = setTimeout(() => {
      const raw = bridge.searchSongs(q) || '[]';
      Promise.resolve(raw).then((json: string) => {
        let list: any[] = [];
        try { list = JSON.parse(json || '[]'); } catch (_) { list = []; }
        if (!list.length) {
          results.style.display = 'block';
          results.innerHTML = '<div style="padding:6px 8px; color:var(--text-muted); font-size:calc(11px + var(--font-offset));">No results</div>';
          return;
        }
        results.style.display = 'block';
        results.innerHTML = list.map((s: any) => {
          const title = s.title || 'Unknown';
          const artist = s.artist || '';
          return `<div class="stm-song-result" data-path="${esc(s.file_path || '')}" style="padding:6px 8px; cursor:pointer; font-size:calc(12px + var(--font-offset)); color:var(--text-main); border-bottom:1px solid var(--border);"
            onmouseenter="this.style.background='var(--bg-panel)'" onmouseleave="this.style.background=''">
            <div style="font-weight:500;">${esc(title)}</div>
            <div style="font-size:calc(10px + var(--font-offset)); color:var(--text-muted);">${esc(artist)}</div>
          </div>`;
        }).join('');
        results.querySelectorAll<HTMLElement>('.stm-song-result').forEach(el => {
          el.addEventListener('click', () => {
            selectedPath = el.dataset.path || '';
            if (selected) {
              selected.style.display = 'block';
              selected.textContent = el.querySelector('div')?.textContent || selectedPath;
            }
            results.style.display = 'none';
            updatePreviewBtn();
          });
        });
      });
    }, 200);
  });
  // stash selection so saveAlarm can read it; applying an existing alarm
  // seeds the same closure so a later search/browse replaces it correctly.
  (input as any)._setSelectedPath = (p: string) => { selectedPath = p; };
  (input as any)._selectedPath = () => selectedPath;
}

function saveAlarm(): void {
  if (!_modal) return;
  const editId = _editingId;
  const orig = editId ? _alarms[_activeTab].find(a => a.id === editId) : undefined;
  const entry: any = {
    id: editId || `stm-${Date.now()}-${_nextId++}`,
    kind: _mode,
    name: (_modal.querySelector('#stm-name') as HTMLInputElement)?.value.trim() || '',
    fade_ms: (parseInt((_modal.querySelector('#stm-fade') as HTMLInputElement)?.value || '5') || 0) * 1000,
    days: _mode === 'at' ? Array.from(_modal.querySelectorAll('.stm-day.active')).map(b => parseInt(b.dataset.day || '0')).filter(Boolean) : [],
    armed: orig ? orig.armed : true,
  };

  if (_mode === 'at') {
    entry.target = _timeValue;
    if (!entry.target) return;
  } else {
    const mins = parseInt((_modal.querySelector('#stm-amount') as HTMLInputElement)?.value || '30') || 30;
    entry.remaining_ms = mins * 60000;
    entry.armed_at = Date.now() / 1000;
  }

  if (_activeTab === 'wake') {
    const vol = parseInt((_modal.querySelector('#stm-volume') as HTMLInputElement)?.value || '50') / 100;
    const srcRadio = _modal.querySelector<HTMLInputElement>('input[name="stm-source"]:checked');
    const srcType = srcRadio?.value || 'queue';
    let srcData = '';
    if (srcType === 'radio') srcData = (_modal.querySelector('#stm-radio') as HTMLSelectElement)?.value || '';
    if (srcType === 'song') {
      const input = _modal.querySelector('#stm-song-search') as any;
      srcData = input?._selectedPath ? input._selectedPath() : '';
    }
    const resume = srcType === 'song' &&
      !!(_modal.querySelector('#stm-resume') as HTMLInputElement)?.checked;
    entry.volume = vol;
    entry.source_type = srcType;
    entry.source_data = srcData;
    entry.resume_music = resume;
    entry.loop = srcType === 'song' && !!(_modal.querySelector('#stm-loop') as HTMLInputElement)?.checked;
  }

  bridge.upsertAlarm(_activeTab, entry);
  _editingId = null;
  _editingAlarm = null;
  setTimeout(refresh, 150);
}

function wireCards(): void {
  if (!_modal) return;

  _modal.querySelectorAll<HTMLElement>('.stm-swatch[data-stm-id]').forEach(card => {
    card.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.stm-delete-btn')) return;
      if ((e.target as HTMLElement).closest('.stm-edit-btn')) return;
      const id = card.dataset.stmId!;
      const alarm = _alarms[_activeTab].find(a => a.id === id);
      if (!alarm) return;
      bridge.setAlarmArmed(_activeTab, id, !alarm.armed);
      setTimeout(refresh, 150);
    });
  });

  _modal.querySelectorAll<HTMLElement>('.stm-edit-btn[data-stm-edit]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.stmEdit!;
      const alarm = _alarms[_activeTab].find(a => a.id === id);
      if (!alarm) return;
      loadAlarmIntoForm(alarm);
    });
  });

  _modal.querySelectorAll<HTMLElement>('.stm-delete-btn[data-stm-delete]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.stmDelete!;
      if (btn.classList.contains('stm-confirming')) {
        if (_deleteTimers.has(id)) { clearTimeout(_deleteTimers.get(id)!); _deleteTimers.delete(id); }
        bridge.deleteAlarm(_activeTab, id);
        setTimeout(refresh, 150);
      } else {
        btn.classList.add('stm-confirming');
        btn.textContent = 'Delete?';
        const timer = setTimeout(() => {
          btn.classList.remove('stm-confirming');
          btn.innerHTML = '<i class="fas fa-trash"></i>';
          _deleteTimers.delete(id);
        }, 3000);
        _deleteTimers.set(id, timer);
      }
    });
  });
}

async function loadRadioFavorites(): Promise<void> {
  if (!_modal) return;
  const select = _modal.querySelector('#stm-radio') as HTMLSelectElement;
  if (!select) return;
  try {
    const favs = JSON.parse(await bridge.getRadioFavorites());
    select.innerHTML = '<option value="">Select station...</option>';
    for (const f of favs) {
      const name = f.name || f.station_name || 'Unknown';
      const url = f.url_resolved || f.url || '';
      if (!url) continue;
      const opt = document.createElement('option');
      opt.value = url;
      opt.textContent = name;
      select.appendChild(opt);
    }
  } catch (_) {}
}

async function refresh(): Promise<void> {
  try {
    const raw = await bridge.getAlarms();
    _alarms = JSON.parse(raw || '{"sleep": [], "wake": []}');
  } catch (_) {}
  renderCards();
}

function dayFullName(iso: number): string {
  const map: Record<number, string> = { 7: 'Sunday', 1: 'Monday', 2: 'Tuesday', 3: 'Wednesday', 4: 'Thursday', 5: 'Friday', 6: 'Saturday' };
  return map[iso] || '';
}

function esc(s: string): string {
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

export function openModal(): void {
  const modal = ensureModal();
  const backdrop = modal.querySelector('.stm-backdrop') as HTMLElement;
  if (backdrop) {
    backdrop.style.display = 'flex';
    renderTab();
    refresh();
  }
}

function closeModal(): void {
  stopPreview();
  if (!_modal) return;
  const backdrop = _modal.querySelector('.stm-backdrop') as HTMLElement;
  if (backdrop) backdrop.style.display = 'none';
}
