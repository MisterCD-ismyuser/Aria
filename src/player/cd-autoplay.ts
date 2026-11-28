// Global "play inserted audio CDs" watcher. This stays active outside the
// Disks page so the setting works while the user is browsing elsewhere.

import * as bridge from '../../bridge.js';
import * as config from '../../config.js';
import { getCdState } from './cd-store.js';
import { playCd, playCdFiles, refreshCd } from './cd-actions.ts';

let _timer: ReturnType<typeof setInterval> | null = null;
let _running = false;
let _baselined = false;
let _lastDisc = '';
let _lastDataDisc = '';
let _dataScanInFlight = false;
let _dataScanDevice = '';
let _dataScanKey = '';
let _dataScanUnwatch: (() => void) | null = null;

function dataDiscKey(drive: any): string {
  return drive.disc_id || `${drive.device}|${drive.media_size_bytes || 0}|${drive.label || ''}`;
}

function watchDataScan(): void {
  if (_dataScanUnwatch) return;
  _dataScanUnwatch = bridge.onCdDataScan((device: string, raw: string) => {
    if (!_dataScanInFlight || device !== _dataScanDevice) return;
    const expectedKey = _dataScanKey;
    _dataScanInFlight = false;
    _dataScanDevice = '';
    _dataScanKey = '';
    let result: any = {};
    try { result = JSON.parse(raw || '{}'); } catch (_) { return; }
    if (!result?.ok || result.backup) return;
    const current = getCdState().activeDrive;
    if (!current || dataDiscKey(current) !== expectedKey) return;
    const files = Array.isArray(result.files) ? result.files : [];
    if (files.length) void playCdFiles(files, 0);
  });
}

async function tick(): Promise<void> {
  if (!bridge.isReady()) return;
  if (config.get('cd_autoplay', false) !== true) return;
  if (_running) return;
  _running = true;
  try {
    if (getCdState().playerActive) return;
    // Never probe or play while burning, verifying, ripping, restoring, or
    // scanning a disc. Re-baseline afterward so the operation's disc is not
    // immediately auto-played when the operation finishes.
    if (await bridge.cdIsBusy()) {
      _baselined = false;
      return;
    }
    await refreshCd(true);
    const state = getCdState();
    const drive = state.activeDrive;

    // The first successful poll establishes the baseline. A disc that was
    // already in the drive when Aria started must not autoplay; only a disc
    // that appears after this point should.
    if (!_baselined) {
      _baselined = true;
      if (drive?.has_media) {
        if (drive.media_kind === 'data') {
          _lastDataDisc = dataDiscKey(drive);
        } else if (drive.media_kind === 'audio' || drive.media_kind === 'mixed') {
          _lastDisc = drive.disc_id || drive.device;
        }
      }
      return;
    }

    if (!drive || !drive.has_media) {
      _lastDisc = '';
      _lastDataDisc = '';
      return;
    }
    if (drive.media_kind === 'data') {
      if (_dataScanInFlight) return;
      const key = dataDiscKey(drive);
      if (!key || key === _lastDataDisc) return;
      _lastDataDisc = key;
      _dataScanDevice = drive.device;
      _dataScanKey = key;
      _dataScanInFlight = true;
      watchDataScan();
      const started = await Promise.resolve(bridge.scanCdData(drive.device));
      if (!started) {
        _dataScanInFlight = false;
        _dataScanDevice = '';
        _dataScanKey = '';
        _lastDataDisc = '';
      }
      return;
    }
    if (drive.media_kind !== 'audio' && drive.media_kind !== 'mixed') return;
    if (!drive.tracks.length || state.playerActive) return;
    const key = drive.disc_id || drive.device;
    if (!key || key === _lastDisc) return;
    _lastDisc = key;
    await playCd(0);
  } finally {
    _running = false;
  }
}

export function initCdAutoplay(): void {
  if (_timer) return;
  _timer = setInterval(() => { void tick(); }, 4000);
  void tick();
}
