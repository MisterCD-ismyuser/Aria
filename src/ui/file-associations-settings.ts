// File-association controls in Settings → General. Registration is explicit;
// startup never changes the user's default applications.

import * as bridge from '../../bridge.js';

async function refreshStatus(): Promise<void> {
  const statusEl = document.getElementById('settings-file-assoc-status');
  const btn = document.getElementById('settings-set-default-player') as HTMLButtonElement | null;
  if (!statusEl || !btn) return;
  try {
    const raw = await bridge.getFileAssociationStatus();
    const data = JSON.parse(raw || '{}');
    const handler = String(data.handler || '');
    if (data.is_default) {
      statusEl.textContent = 'Aria is your default audio player.';
      btn.textContent = 'Default';
      btn.disabled = true;
    } else {
      statusEl.textContent = handler ? `Current default: ${handler}` : 'No default audio player is set.';
      btn.textContent = 'Set as Default';
      btn.disabled = false;
    }
  } catch (_) {
    statusEl.textContent = 'Could not read file associations.';
    btn.disabled = false;
  }
}

function wireButton(): void {
  const btn = document.getElementById('settings-set-default-player') as HTMLButtonElement | null;
  if (!btn || btn.dataset.wired === '1') return;
  btn.dataset.wired = '1';
  btn.addEventListener('click', async () => {
    const statusEl = document.getElementById('settings-file-assoc-status');
    btn.disabled = true;
    if (statusEl) statusEl.textContent = 'Setting default audio player…';
    try {
      const raw = await bridge.setDefaultAudioPlayer();
      const data = JSON.parse(raw || '{}');
      if (data.ok) {
        if (statusEl) statusEl.textContent = 'Aria is your default audio player.';
        btn.textContent = 'Default';
        return;
      }
      if (statusEl) statusEl.textContent = data.error || 'Could not set the default audio player.';
    } catch (_) {
      if (statusEl) statusEl.textContent = 'Could not set the default audio player.';
    }
    btn.disabled = false;
  });
}

function refresh(): void {
  wireButton();
  void refreshStatus();
}

document.addEventListener('open-settings', refresh);
document.getElementById('btn-settings')?.addEventListener('click', refresh);
document.addEventListener('bridge-ready', refresh, { once: true });
