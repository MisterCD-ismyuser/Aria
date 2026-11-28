// ── Global Player Bar - thin container that swaps between music and audiobook bars ──
//
// Mode is playback-based: which bar is shown depends on what's playing,
// not which page the user is on.

import { subscribe, getState, PlayerStoreState } from "../store.js";
import { subscribeAudiobook, getAudiobookState } from "../audiobook-queue.ts";
import { subscribeCd, getCdState } from "../cd-store.js";
import { mountMusicBar, destroyMusicBar } from "./music-bar.js";
import { mountAudiobookBar, destroyAudiobookBar } from "./audiobook-bar.js";
import { mountCdBar, destroyCdBar } from "./cd-bar.js";

let _currentMode: 'music' | 'audiobook' | 'cd' = 'music';
let _unsubMusic: (() => void) | null = null;
let _unsubAudiobook: (() => void) | null = null;
let _unsubCd: (() => void) | null = null;
let _mounted = false;

export function mountGlobalPlayer(): void {
    if (_mounted) return;
    const host = document.getElementById('global-player-bar');
    if (!host) {
        if (document.readyState === 'loading') {
            document.addEventListener("DOMContentLoaded", mountGlobalPlayer, { once: true });
        }
        return;
    }

    // Subscribe to all player stores for mode detection
    _unsubMusic = subscribe(() => checkAndSwitch());
    _unsubAudiobook = subscribeAudiobook(() => checkAndSwitch());
    _unsubCd = subscribeCd(() => checkAndSwitch());

    // Initial render
    showBar(_currentMode);
    _mounted = true;
}

function checkAndSwitch(): void {
    const newMode = checkMode();
    if (newMode !== _currentMode) {
        switchBar(newMode);
    }
}

function checkMode(): 'music' | 'audiobook' | 'cd' {
  // Radio uses the music bar - it must win over any lingering aux mode.
  if (document.body.classList.contains('radio-active')) return 'music';
  if (getCdState().playerActive) return 'cd';
  const abState = getAudiobookState();
  if (abState.mode === 'playing') {
    return 'audiobook';
  }
  return 'music';
}

function switchBar(newMode: 'music' | 'audiobook' | 'cd'): void {
    if (_currentMode === 'music') destroyMusicBar();
    else if (_currentMode === 'audiobook') destroyAudiobookBar();
    else destroyCdBar();

    _currentMode = newMode;
    showBar(newMode);
}

function showBar(mode: 'music' | 'audiobook' | 'cd'): void {
    const musicBar = document.getElementById('music-player-bar');
    const audiobookBar = document.getElementById('audiobook-player-bar');
    const cdBar = document.getElementById('cd-player-bar');

    if (musicBar) musicBar.style.display = mode === 'music' ? '' : 'none';
    if (audiobookBar) audiobookBar.style.display = mode === 'audiobook' ? '' : 'none';
    if (cdBar) cdBar.style.display = mode === 'cd' ? '' : 'none';

    if (mode === 'music') mountMusicBar();
    else if (mode === 'audiobook') mountAudiobookBar();
    else mountCdBar();
}

// ── Post-mount config restore ──
// Called after bridge is ready to push saved volume/speed to mpv

import * as service from "../service.js";
import * as config from "../../../config.js";
import * as bridge from "../../../bridge.js";

export function applySavedPrefs(): void {
    service.setSkipPersist(true);
    try {
        const v = config.get("volume", 0.5);
        service.setVolume(typeof v === 'number' ? v : 0.5);

        const spd = config.get("playback_speed", 1);
        service.setSpeed(typeof spd === 'number' ? spd : 1);

        const cf = config.get("crossfade_seconds", 0);
        bridge.setCrossfadeSeconds(typeof cf === 'number' ? cf : 0);
    } finally {
        service.setSkipPersist(false);
    }
}
