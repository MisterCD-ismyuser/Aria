import * as bridge from '../../bridge.js';

let _modal: HTMLElement | null = null;

function ensureModal(): HTMLElement {
  if (_modal) return _modal;
  _modal = document.createElement('div');
  _modal.id = 'app-close-warning';
  _modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.55); z-index:310; display:none; align-items:center; justify-content:center;';
  _modal.innerHTML = `
    <div style="background:var(--bg-panel); border:1px solid var(--border); border-radius:12px; width:400px; padding:24px; text-align:center; box-shadow:0 8px 32px rgba(0,0,0,0.5);">
      <i id="acw-icon" class="fas fa-clock" style="font-size:calc(28px + var(--font-offset)); color:var(--accent);"></i>
      <div id="acw-body" style="font-size:calc(14px + var(--font-offset)); color:var(--text-main); margin-top:12px; line-height:1.6;"></div>
      <div style="display:flex; gap:8px; margin-top:18px;">
        <button id="app-close-cancel" class="btn" style="flex:1; padding:10px; font-size:calc(14px + var(--font-offset));">Cancel</button>
        <button id="app-close-exit" class="btn btn-primary" style="flex:1; padding:10px; font-size:calc(14px + var(--font-offset));">Exit</button>
      </div>
    </div>
  `;
  document.body.appendChild(_modal);
  _modal.querySelector('#app-close-cancel')?.addEventListener('click', () => {
    const reason = _modal?.dataset.reason || 'alarm';
    hide();
    // Cancel the close: for unsaved editor work, take the user to the editor
    // where they can resume/discard the work.
    if (reason === 'editor') {
      window.location.hash = '#/editor';
    }
  });
  _modal.querySelector('#app-close-exit')?.addEventListener('click', () => {
    const reason = _modal?.dataset.reason || 'alarm';
    hide();
    if (reason === 'editor') {
      // Discard the unsaved-work flag so the resume prompt won't show again,
      // then actually close.
      import('../../state.js').then(m => m.markClean()).then(() => {
        bridge.confirmAppClose();
      });
    } else {
      bridge.confirmAppClose();
    }
  });
  return _modal;
}

function show(reason: string): void {
  ensureModal();
  if (!_modal) return;
  const isEditor = reason === 'editor';
  const body = _modal.querySelector<HTMLElement>('#acw-body')!;
  const icon = _modal.querySelector<HTMLElement>('#acw-icon')!;
  const exitBtn = _modal.querySelector<HTMLButtonElement>('#app-close-exit')!;
  if (isEditor) {
    body.textContent = 'You have unsaved work in the Lyrics Editor. Are you sure you want to exit?';
    icon.className = 'fas fa-file-pen';
    exitBtn.textContent = 'Exit and Discard';
  } else {
    body.textContent = 'You have a wake timer/alarm turned on. Closing the application will prevent this from triggering. Are you sure you want to exit?';
    icon.className = 'fas fa-clock';
    exitBtn.textContent = 'Exit';
  }
  _modal.dataset.reason = reason;
  _modal.style.display = 'flex';
}

function hide(): void {
  if (_modal) _modal.style.display = 'none';
}

export function initCloseWarning(): void {
  bridge.onAppCloseWarning((payload: any) => {
    show(payload && payload.reason === 'editor' ? 'editor' : 'alarm');
  });
}
