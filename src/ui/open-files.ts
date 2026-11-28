// ── External file opening ──
// Files forwarded by the file manager/CLI are drained here and handed to the
// normal queue. Files outside the library arrive as transient items.

import * as bridge from '../../bridge.js';
import { playNow } from '../player/queue-actions.ts';

let _wired = false;
let _draining = false;

function toast(message: string): void {
  const el = document.createElement('div');
  el.textContent = message;
  el.style.cssText = 'position:fixed; bottom:20px; left:50%; transform:translateX(-50%); background:var(--bg-panel); color:var(--text-main); border:1px solid var(--border); border-radius:8px; padding:8px 18px; font-size:calc(13px + var(--font-offset)); z-index:99999; box-shadow:0 2px 8px rgba(0,0,0,0.3); pointer-events:none; max-width:70vw;';
  document.body.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity 0.3s';
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 300);
  }, 2600);
}

async function value<T>(input: T | Promise<T>): Promise<T> {
  return input && typeof (input as any).then === 'function' ? await input : input;
}

async function drain(): Promise<void> {
  if (_draining || !bridge.isReady()) return;
  _draining = true;
  try {
    for (;;) {
      const rawPaths = await value(bridge.takePendingOpenFiles());
      let paths: string[] = [];
      try { paths = JSON.parse(rawPaths || '[]'); } catch (_) { paths = []; }
      if (!Array.isArray(paths) || paths.length === 0) return;

      const rawResolved = await value(bridge.resolveOpenFiles(JSON.stringify(paths)));
      let resolved: { songs?: any[]; errors?: { path?: string; error?: string }[] } = {};
      try { resolved = JSON.parse(rawResolved || '{}'); } catch (_) { resolved = {}; }

      const songs = Array.isArray(resolved.songs) ? resolved.songs : [];
      if (songs.length > 0) playNow(songs);

      const errors = Array.isArray(resolved.errors) ? resolved.errors : [];
      if (errors.length > 0) {
        const first = errors[0];
        const name = first.path ? first.path.split('/').pop() : '';
        toast(first.error ? `${name ? name + ': ' : ''}${first.error}` : 'Could not open file');
      }
    }
  } finally {
    _draining = false;
  }
}

export function initOpenFiles(): void {
  if (_wired) return;
  if (!bridge.isReady()) {
    document.addEventListener('bridge-ready', initOpenFiles, { once: true });
    return;
  }
  _wired = true;
  bridge.onPlayerEvent((event: string) => {
    if (event === 'open_files_available') void drain();
  });
  document.addEventListener('bridge-ready', () => { void drain(); }, { once: true });
  void drain();
}
