// Diagnostics export control in Settings → About.

import * as bridge from '../../bridge.js';

let _lastPath = '';
let _busy = false;

function setStatus(message: string, show: boolean): void {
  const el = document.getElementById('settings-diagnostics-status');
  if (!el) return;
  el.textContent = message;
  el.style.display = show ? 'block' : 'none';
}

function setRevealVisible(visible: boolean): void {
  const btn = document.getElementById('settings-reveal-diagnostics') as HTMLElement | null;
  if (btn) btn.style.display = visible ? '' : 'none';
}

async function exportNow(): Promise<void> {
  if (_busy) return;
  _busy = true;
  const btn = document.getElementById('settings-export-diagnostics') as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  setRevealVisible(false);
  setStatus('Creating diagnostics bundle…', true);
  try {
    const raw = await bridge.exportDiagnostics();
    const data = JSON.parse(raw || '{}');
    if (data.ok && data.path) {
      _lastPath = String(data.path);
      setStatus('Saved: ' + _lastPath, true);
      setRevealVisible(true);
    } else {
      setStatus(data.error || 'Could not create diagnostics bundle.', true);
    }
  } catch (_) {
    setStatus('Could not create diagnostics bundle.', true);
  } finally {
    _busy = false;
    if (btn) btn.disabled = false;
  }
}

function wire(): void {
  const btn = document.getElementById('settings-export-diagnostics') as HTMLButtonElement | null;
  if (btn && btn.dataset.wired !== '1') {
    btn.dataset.wired = '1';
    btn.addEventListener('click', () => { void exportNow(); });
  }
  const reveal = document.getElementById('settings-reveal-diagnostics');
  if (reveal && reveal.dataset.wired !== '1') {
    reveal.dataset.wired = '1';
    reveal.addEventListener('click', () => {
      if (_lastPath) bridge.revealInFileManager(_lastPath);
    });
  }
}

document.addEventListener('open-settings', wire);
document.getElementById('btn-settings')?.addEventListener('click', wire);
document.addEventListener('bridge-ready', wire, { once: true });
