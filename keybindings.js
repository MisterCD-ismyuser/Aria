// ── Keybindings System ──
import { $ } from './db.js';
import * as config from './config.js';

// Default keybindings: action name → key combo string
export const DEFAULT_BINDINGS = {
  play_pause: 'Space',
  stop: 'x',
  mute: 'm',
  seek_back: 'ArrowLeft',
  seek_forward: 'ArrowRight',
  prev_track: 'mod+ArrowLeft',
  next_track: 'mod+ArrowRight',
  volume_up: 'mod+ArrowUp',
  volume_down: 'mod+ArrowDown',
  cycle_repeat: 'r',
  repeat_word: 'w',
  repeat_line: 'e',
  repeat_song: 'r',
  word_tap: 't',
  prev_word: ',',
  next_word: '.',
  nudge_back: '[',
  nudge_forward: ']',
  add_line: 'n',
  delete_selected: 'Delete',
  search: 'mod+f',
  prev_line: 'ArrowUp',
  next_line: 'ArrowDown',
  first_line: 'Home',
  last_line: 'End',
  page_up: 'PageUp',
  page_down: 'PageDown',
  undo: 'mod+z',
  redo: 'mod+y',
  fullscreen: 'F11',
};

// Human-readable labels for each action
export const ACTION_LABELS = {
  play_pause: 'Play / Pause',
  stop: 'Stop',
  mute: 'Mute / Unmute',
  seek_back: 'Seek Back',
  seek_forward: 'Seek Forward',
  prev_track: 'Previous Track',
  next_track: 'Next Track',
  volume_up: 'Volume Up',
  volume_down: 'Volume Down',
  cycle_repeat: 'Cycle Repeat Mode',
  repeat_word: 'Repeat Word',
  repeat_line: 'Repeat Line',
  repeat_song: 'Repeat Song',
  word_tap: 'Set Word Timestamp',
  prev_word: 'Previous Word',
  next_word: 'Next Word',
  nudge_back: 'Nudge -100ms',
  nudge_forward: 'Nudge +100ms',
  add_line: 'Add New Line',
  delete_selected: 'Delete Selected',
  search: 'Search',
  prev_line: 'Previous Line',
  next_line: 'Next Line',
  first_line: 'First Line',
  last_line: 'Last Line',
  page_up: 'Page Up',
  page_down: 'Page Down',
  undo: 'Undo',
  redo: 'Redo',
  fullscreen: 'Fullscreen',
};

// Category for each action (for grouping in settings UI)
export const ACTION_CATEGORIES = {
  play_pause: 'playback', stop: 'playback', mute: 'playback',
  seek_back: 'playback', seek_forward: 'playback',
  prev_track: 'playback', next_track: 'playback',
  volume_up: 'playback', volume_down: 'playback',
  cycle_repeat: 'playback', fullscreen: 'playback',

  repeat_word: 'editor', repeat_line: 'editor', repeat_song: 'editor',
  word_tap: 'editor', prev_word: 'editor', next_word: 'editor',
  nudge_back: 'editor', nudge_forward: 'editor',
  add_line: 'editor', delete_selected: 'editor',
  search: 'editor',
  prev_line: 'editor', next_line: 'editor',
  first_line: 'editor', last_line: 'editor',
  page_up: 'editor', page_down: 'editor',
  undo: 'editor', redo: 'editor',
};

export const CATEGORY_LABELS = {
  playback: 'Playback',
  editor: 'Lyrics Editor',
};

// Actions that are allowed to share the same keybinding without conflict
export const COMPATIBLE_GROUPS = new Set([
  'repeat_word', 'repeat_line', 'repeat_song', 'cycle_repeat',
]);

let _bindings = { ...DEFAULT_BINDINGS };

// Convert a KeyboardEvent to a combo string like "mod+z" or "shift+j"
export function eventToCombo(e) {
  const parts = [];
  if (e.ctrlKey || e.metaKey) parts.push('mod');
  if (e.shiftKey) parts.push('shift');
  if (e.altKey) parts.push('alt');
  const key = e.key;
  // Don't add modifier keys themselves
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(key)) return null;
  parts.push(key);
  return parts.join('+');
}

// Check if a keyboard event matches a combo string
export function matchesCombo(e, combo) {
  const parts = combo.toLowerCase().split('+');
  const key = parts[parts.length - 1];
  const wantsMod = parts.includes('mod');
  const wantsShift = parts.includes('shift');
  const wantsAlt = parts.includes('alt');
  const isMod = e.ctrlKey || e.metaKey;

  if (wantsMod !== isMod) return false;
  if (wantsShift !== e.shiftKey) return false;
  if (wantsAlt !== e.altKey) return false;

  // Match the key
  const eventKey = e.key.toLowerCase();
  const eventCode = e.code;
  return eventKey === key.toLowerCase() || eventCode === key;
}

// Format a combo string for display: "mod+z" → "Ctrl+Z"
export function formatCombo(combo) {
  const isMac = navigator.platform.includes('Mac');
  return combo
    .replace(/mod/gi, isMac ? 'Cmd' : 'Ctrl')
    .replace(/shift/gi, 'Shift')
    .replace(/alt/gi, 'Alt')
    .replace(/\b(\w)/g, (m) => m.toUpperCase())
    .replace(/\+/g, ' + ')
    .replace(/ArrowLeft/g, '←')
    .replace(/ArrowRight/g, '→')
    .replace(/ArrowUp/g, '↑')
    .replace(/ArrowDown/g, '↓')
    .replace(/PageUp/g, 'PgUp')
    .replace(/PageDown/g, 'PgDn');
}

// Actions that no longer have keybindings (accessible via buttons only).
export const REMOVED_BINDINGS = new Set(['load_audio', 'load_lyrics', 'auto_time']);

// A previous build briefly bound short-seek to Ctrl+Arrow. Those combos now
// belong to Previous/Next Track, so move any saved seek bindings back to the
// plain arrow keys while leaving real customizations alone.
const LEGACY_MOD_SEEK = {
  seek_back: 'mod+ArrowLeft',
  seek_forward: 'mod+ArrowRight',
};

// Load bindings from config (fall back to defaults)
export function loadBindings() {
  try {
    const saved = config.get('keybindings');
    if (saved) {
      const filtered = Object.fromEntries(Object.entries(saved).filter(([k]) => !REMOVED_BINDINGS.has(k)));
      for (const [action, legacy] of Object.entries(LEGACY_MOD_SEEK)) {
        if (filtered[action] === legacy) filtered[action] = DEFAULT_BINDINGS[action];
      }
      _bindings = { ...DEFAULT_BINDINGS, ...filtered };
    }
  } catch (e) {
    console.warn('[Keybindings] Failed to load:', e);
    _bindings = { ...DEFAULT_BINDINGS };
  }
  return _bindings;
}

// Save bindings to config
export function saveBindings(bindings) {
  _bindings = { ...bindings };
  config.set('keybindings', _bindings);
}

// Reset to defaults
export function resetBindings() {
  _bindings = { ...DEFAULT_BINDINGS };
  config.set('keybindings', undefined);
  return _bindings;
}

// Get current bindings
export function getBindings() {
  return { ..._bindings };
}

// Find which action is bound to a given combo (returns action name or null)
export function findByCombo(combo) {
  const lower = combo.toLowerCase();
  for (const [action, binding] of Object.entries(_bindings)) {
    if (binding.toLowerCase() === lower) return action;
  }
  return null;
}

// Keybind recorder: listens for keydown on an element, returns a Promise with the combo
export function recordKeybind(element) {
  return new Promise((resolve) => {
    const handler = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        element.removeEventListener('keydown', handler);
        element.textContent = element._originalText || '';
        element.classList.remove('recording');
        resolve(null);
        return;
      }
      const combo = eventToCombo(e);
      if (combo) {
        element.removeEventListener('keydown', handler);
        element.textContent = formatCombo(combo);
        element.classList.remove('recording');
        resolve(combo);
      }
    };
    element._originalText = element.textContent;
    element.textContent = 'Press keys...';
    element.classList.add('recording');
    element.addEventListener('keydown', handler, { once: false });
  });
}

// Initialize bindings from config on module load
loadBindings();
