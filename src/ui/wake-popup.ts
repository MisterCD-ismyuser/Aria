import * as bridge from '../../bridge.js';

let _popup: HTMLElement | null = null;
let _wired = false;

function fmt12(hhmm: string): string {
  const [h, mm] = (hhmm || '').split(':').map(Number);
  if (isNaN(h)) return hhmm;
  const h12 = h % 12 || 12;
  const merid = h >= 12 ? 'PM' : 'AM';
  return `${h12}:${String(mm || 0).padStart(2, '0')} ${merid}`;
}

function escHtml(s: string): string {
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

function ensurePopup(): HTMLElement {
  if (_popup) return _popup;
  _popup = document.createElement('div');
  _popup.id = 'wake-popup';
  _popup.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.55); z-index:300; display:none; align-items:center; justify-content:center;';
  _popup.innerHTML = `
    <div style="background:var(--bg-panel); border:1px solid var(--border); border-radius:12px; width:340px; padding:24px; text-align:center; box-shadow:0 8px 32px rgba(0,0,0,0.5);">
      <i class="fas fa-bell" style="font-size:calc(34px + var(--font-offset)); color:var(--accent);"></i>
      <div style="font-size:calc(18px + var(--font-offset)); font-weight:600; color:var(--text-main); margin-top:10px;">Wake Alarm</div>
      <div id="wake-popup-info" style="font-size:calc(12px + var(--font-offset)); color:var(--text-muted); margin-top:8px; line-height:1.6;"></div>
      <div id="wake-popup-actions" style="display:flex; gap:8px; margin-top:16px;"></div>
    </div>
  `;
  document.body.appendChild(_popup);
  return _popup;
}

function wire(): void {
  if (_wired) return;
  _wired = true;
  bridge.onWakeFired((entryJson: string) => {
    ensurePopup();
    let entry: any = {};
    try { entry = JSON.parse(entryJson || '{}'); } catch (_) {}

    const info = _popup?.querySelector('#wake-popup-info');
    if (info) {
      const vol = Math.round((entry.volume ?? 0.5) * 100);
      const src = entry.source_type === 'radio' ? 'Radio'
        : entry.source_type === 'song' ? 'Song' : 'Queue';
      let title = '';
      if (entry.name) title = entry.name;
      else if (entry.kind === 'at') title = fmt12(entry.target || '');
      else title = `${Math.max(1, Math.round((entry.remaining_ms || 0) / 60000))} min`;
      info.innerHTML = `<div style="font-size:calc(16px + var(--font-offset)); font-weight:600; color:var(--text-main); margin-bottom:4px;">${escHtml(title)}</div>${src} at ${vol}% volume` +
        (entry.source_type === 'song'
          ? ''
          : '<div style="font-size:calc(11px + var(--font-offset)); color:var(--text-muted); margin-top:6px;">Dismiss keeps this source playing; Silence stops it.</div>');
    }

    const actions = _popup?.querySelector('#wake-popup-actions');
    if (actions) {
      actions.innerHTML = '';
      const mkBtn = (label: string, cls: string, action: string) => {
        const b = document.createElement('button');
        b.className = 'btn ' + cls;
        b.textContent = label;
        b.style.cssText = 'flex:1; padding:10px; font-size:calc(14px + var(--font-offset));';
        b.addEventListener('click', () => {
          bridge.dismissWakeAlarm(action);
          hidePopup();
        });
        actions.appendChild(b);
      };
      if (entry.source_type === 'song') {
        mkBtn('Dismiss', 'btn-primary', 'dismiss');
      } else {
        mkBtn('Silence', 'btn', 'silence');
        mkBtn('Dismiss (keep playing)', 'btn-primary', 'dismiss_window');
      }
    }

    if (_popup) _popup.style.display = 'flex';
  });
}

function hidePopup(): void {
  if (_popup) _popup.style.display = 'none';
}

export function initWakePopup(): void {
  wire();
}
