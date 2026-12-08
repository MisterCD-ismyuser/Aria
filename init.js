
import { $, saveFileToDB } from './db.js';
import { S } from './state.js';
import { ASR_MODELS, startElapsedTimer, stopElapsedTimer, hideAutoTimeModal } from './auto-time.js';
import { handleLyricsFile } from './import-export.js';
import { updateEditHighlighter, startEditSync } from './editing.js';
import { detectBgRoles, lineMainStartMs } from './parser.js';
import * as bridge from './bridge.js';
import * as config from './config.js';
import { localUrl } from './src/ui/shared.js';

function showToast(msg) {
    const el = document.createElement('div');
    el.textContent = msg;
    el.className = 'aria-toast';
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2500);
}

export function normalizeLines(tgts) {
    if (!tgts) return;
    const bgEnabled = config.get('bg_vocals_enabled', true);
    tgts.forEach(l => {
        if (l.words && l.words.length > 0) {
            // Background vocals are detected by (parens) but parens are NEVER stripped.
            // detectBgRoles marks fully-wrapped (word) tokens and multi-token
            // parenthetical runs (e.g. "(My dad's lost it!)") as x-bg.
            if (bgEnabled) {
                const roles = detectBgRoles(l.words.map(w => w.text));
                l.words.forEach((w, i) => {
                    if (roles[i]) w.role = 'x-bg';
                });
            }
            const hasRealText = l.words.some(w => {
                const t = (w.text || "").trim();
                return t !== "" && t !== "\\" && t !== "\"";
            });
            if (!hasRealText) {
                l.words = null;
                l.text = "";
            }
        }
    });
}

export async function decodeAudioForWaveform(arrayBuffer) {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return;
    const ctx = new AudioContext();
    try {
        const bufferCopy = arrayBuffer.slice(0);
        S.audioBuffer = await ctx.decodeAudioData(bufferCopy);
        S.waveformCache.clear();
        const { renderTimeline } = await import('./script.js');
        renderTimeline();
    } catch (e) {
        console.warn("Waveform decoding failed for direct input, trying WAV fallback", e);
        try {
            const { getState } = await import('./src/player-store.js');
            const trackPath = getState().track?.path;
            if (trackPath) {
                const bridge = await import('./bridge.js');
                const port = await bridge.getHttpPort();
                if (port) {
                    const urlPath = '/local-wav' + trackPath.split('/').map(encodeURIComponent).join('/');
                    const resp = await fetch(`http://127.0.0.1:${port}${urlPath}`);
                    if (resp.ok) {
                        const wavBuffer = await resp.arrayBuffer();
                        S.audioBuffer = await ctx.decodeAudioData(wavBuffer);
                        S.waveformCache.clear();
                        const { renderTimeline } = await import('./script.js');
                        renderTimeline();
                        return;
                    }
                }
            }
        } catch (fallbackErr) {
            console.error("Waveform WAV fallback also failed", fallbackErr);
        }
    } finally {
        ctx.close();
    }
}

export function drawWaveformForLine(container, line) {
    if (!S.audioBuffer || !S.isWaveformEnabled) {
        container.style.backgroundImage = 'none';
        return false;
    }
    
    const width = container.clientWidth;
    const height = container.clientHeight;
    
    if (width <= 0 || height <= 0) return false;
    
    // BG vocals get a purple waveform; main vocals use the accent color.
    const isBg = container.classList.contains('bg-row') ||
        (typeof container.closest === 'function' && container.closest('.timeline-track.all-bg') !== null);

    // Check cache to avoid re-rendering same segments
    const cacheKey = `${line.id}-${line.startMs}-${line.endMs}-${width}-${height}-${isBg ? 'bg' : 'main'}`;
    if (S.waveformCache.has(cacheKey)) {
        container.style.backgroundImage = `url(${S.waveformCache.get(cacheKey)})`;
        return;
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    
    const ctx = canvas.getContext('2d');
    const data = S.audioBuffer.getChannelData(0);
    const startIdx = Math.floor((line.startMs / 1000) * S.audioBuffer.sampleRate);
    const endIdx = Math.floor((line.endMs / 1000) * S.audioBuffer.sampleRate);
    const sampleDuration = endIdx - startIdx;
    
    if (sampleDuration <= 0) return;
    
    const amp = height / 2;
    
    // Find local max for normalization within this line
    let localMax = 0.01;
    for (let i = 0; i < width; i++) {
        const idx = startIdx + Math.floor(i * (sampleDuration / width));
        if (idx >= data.length) break;
        const v = Math.abs(data[idx]);
        if (v > localMax) localMax = v;
    }

    // Modern Waveform Style - read color from CSS variable
    const colorVar = isBg ? '--bg-highlight' : '--accent';
    const accentColor = getComputedStyle(document.documentElement).getPropertyValue(colorVar).trim() || '#66b3ff';
    const r = parseInt(accentColor.slice(1,3), 16);
    const g = parseInt(accentColor.slice(3,5), 16);
    const b = parseInt(accentColor.slice(5,7), 16);
    ctx.fillStyle = `rgba(${r},${g},${b},0.6)`;
    
    const step = sampleDuration / width;
    for (let i = 0; i < width; i++) {
        let min = 1.0, max = -1.0;
        const bucketStart = startIdx + Math.floor(i * step);
        const bucketEnd = startIdx + Math.floor((i + 1) * step);
        
        for (let j = bucketStart; j < bucketEnd; j++) {
            if (j >= data.length) break;
            const datum = data[j];
            if (datum < min) min = datum;
            if (datum > max) max = datum;
        }
        
        // Normalization and Symmetric Drawing
        const peak = Math.max(Math.abs(min), Math.abs(max));
        const normPeak = peak / localMax;
        
        // Draw bars with 2px width for better visibility
        const h = Math.max(2, normPeak * height);
        const y = (height - h) / 2; // Perfectly centered
        
        // Draw slightly wider bars for clarity
        if (i % 2 === 0) {
            ctx.fillRect(i, y, 2, h);
        }
    }
    
    // Add a subtle center line
    ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
    ctx.fillRect(0, amp, width, 1);
    
    const dataUrl = canvas.toDataURL();
    S.waveformCache.set(cacheKey, dataUrl);
    container.style.backgroundImage = `url(${dataUrl})`;
    container.style.backgroundSize = '100% 100%';
    container.style.backgroundRepeat = 'no-repeat';
    container.style.backgroundPosition = '0 0';
    return true;
}

// ══════════════════════════════════════════════════════════════════════════════
// PyQt6 Bridge Integration
// ══════════════════════════════════════════════════════════════════════════════

window._autoTimeResultCallback = null;

// Called by Python to load audio from a native file dialog path
export function loadAudioFromPath(path) {
    console.log('[Bridge] Loading audio from:', path);
    // Hand off to the player service. State will be pushed to the store
    // by bridge-adapter; renderers subscribe to it.
    const onEditor = (window.location.hash || '').startsWith('#/editor');
    window._nativeAudioPath = path;
    import('./src/player/service.ts').then(svc => {
        svc.loadTrack(path, true, onEditor);
    });
    const fullName = path.split('/').pop().split('\\').pop();
    S.audioFilename = fullName.replace(/\.[^/.]+$/, '');
    S.audioFullname = fullName;
    S.originalFilename = S.audioFilename;
    document.dispatchEvent(new Event('audio-loaded'));
}

// Called by Python to load lyrics from a native file dialog path
export function loadLyricsFromPath(path) {
    console.log('[Lyrics] Loading from:', path);
    // Use the local HTTP server route instead of file:// (Qt blocks file:// fetch)
    var fetchUrl;
    if (path.startsWith('http://') || path.startsWith('https://')) {
        fetchUrl = path;
    } else {
        fetchUrl = localUrl(path);
    }
    console.log('[Lyrics] Fetching:', fetchUrl);
    return import('./parser.js').then(function(parser) {
        return parser.fetchTextOrGzip(fetchUrl);
    }).then(function(text) {
        console.log('[Lyrics] Got', text.length, 'chars');
        const fileName = path.split('/').pop().split('\\').pop();
        const file = new File([text], fileName, { type: 'text/plain' });
        handleLyricsFile(file);
    }).catch(function(err) {
        console.error('[Lyrics] Failed to load:', err);
    });
}

export function appendDebugLog(msg) {
    if (!window._debugEntries) {
        window._debugEntries = [];
    }
    window._debugEntries.push(msg);
    var count = window._debugEntries.length;
    var panel = $('auto-time-debug-panel');
    var log = $('auto-time-debug-log');
    var countEl = $('auto-time-debug-count');
    if (panel) panel.style.display = 'block';
    if (countEl) countEl.textContent = count;
    if (log) {
        log.textContent += msg + '\n';
        log.scrollTop = log.scrollHeight;
    }
}

export function clearDebugLog() {
    window._debugEntries = [];
    var log = $('auto-time-debug-log');
    var countEl = $('auto-time-debug-count');
    var panel = $('auto-time-debug-panel');
    if (log) log.textContent = '';
    if (countEl) countEl.textContent = '0';
    if (panel) panel.style.display = 'none';
}
window.appendDebugLog = appendDebugLog;
window.clearDebugLog = clearDebugLog;

// Called by Python with Auto-Time transcription results (word-level timestamps)
export function handleAutoTimeResult(jsonStr) {
    console.log('[DBG JS] handleAutoTimeResult called  S.whisperRunning=' + S.whisperRunning + '  _autoTimeProcessing=' + window._autoTimeProcessing + '  hasCallback=' + !!window._autoTimeResultCallback);
    if (window._autoTimeResultCallback) {
        window._autoTimeResultCallback(jsonStr);
        window._autoTimeResultCallback = null;
    }
}

// Expose bridge-called functions on window for Python _run_js
window.handleAutoTimeResult = handleAutoTimeResult;
window.loadAudioFromPath = loadAudioFromPath;
window.loadLyricsFromPath = loadLyricsFromPath;

// ══════════════════════════════════════════════════════════════════════════════
// SPA Editor Lifecycle
// ══════════════════════════════════════════════════════════════════════════════

// Keep references for cleanup
let _onProgressHandler = null;
let _onErrorHandler = null;
let _onDebugLogHandler = null;
let _bridgeReadyListener = null;

(function() {
    const originalStartAutoTime = window.startAutoTime;
    if (typeof originalStartAutoTime !== 'function') return;

    function _tryWireDebugLog() {
        if (bridge.isReady()) {
            _onDebugLogHandler = function(msg) {
                appendDebugLog(msg);
            };
            bridge.onDebugLog(_onDebugLogHandler);
            return true;
        }
        return false;
    }

    if (!_tryWireDebugLog()) {
        _bridgeReadyListener = function() { _tryWireDebugLog(); };
        document.addEventListener('bridge-ready', _bridgeReadyListener);
    }

    window.startAutoTime = async function() {
        console.log('[DBG JS] startAutoTime called  audioBuffer=' + !!S.audioBuffer + '  S.whisperRunning=' + S.whisperRunning + '  _autoTimeProcessing=' + window._autoTimeProcessing);
        if (!S.audioBuffer) { console.warn('[aria-player] startAutoTime: no audio buffer'); return; }
        if (S.whisperRunning) { console.warn('[DBG JS] startAutoTime BLOCKED: S.whisperRunning=true'); return; }
        if (!bridge.isReady()) {
            return originalStartAutoTime();
        }

        clearDebugLog();

        let useDemucs = $('auto-time-demucs') && $('auto-time-demucs').checked;
        var modelKey = $('auto-time-model-select').value;
        const lang = $('auto-time-lang-select') ? $('auto-time-lang-select').value : '';
        const demucsModelValue = $('auto-time-demucs-model') ? $('auto-time-demucs-model').value : 'htdemucs';
        const separatorType = demucsModelValue === 'roformer' ? 'roformer' : 'demucs';
        const demucsModel = demucsModelValue === 'roformer' ? 'htdemucs_ft' : demucsModelValue;

        var installedVariant = config.get('installed_variant');
        var isCpu = !installedVariant || installedVariant === 'cpu';
        if (isCpu) {
            var fastAsr = ['whisper_small', 'parakeet_0.6B', 'qwen3_0.6B'];
            var fastSep = ['htdemucs'];
            var slowModels = [];
            if (fastAsr.indexOf(modelKey) === -1) {
                var info = ASR_MODELS[modelKey];
                slowModels.push('Transcription: ' + (info ? info.label : modelKey));
            }
            if (useDemucs && fastSep.indexOf(demucsModelValue) === -1) {
                var sepLabels = { 'htdemucs_ft': 'htdemucs_ft (best quality)', 'roformer': 'BS-RoFormer (best quality)' };
                slowModels.push('Separation: ' + (sepLabels[demucsModelValue] || demucsModelValue));
            }
            if (slowModels.length > 0) {
                var proceed = await new Promise(function(resolve) {
                    $('cpu-warning-models').innerHTML = slowModels.join('<br>');
                    $('cpu-warning-modal').style.display = 'flex';
                    $('cpu-warning-continue').onclick = function() {
                        $('cpu-warning-modal').style.display = 'none';
                        resolve(true);
                    };
                    $('cpu-warning-cancel').onclick = function() {
                        $('cpu-warning-modal').style.display = 'none';
                        resolve(false);
                    };
                });
                if (!proceed) return;
            }
        }

        // Memory-limit pre-flight: warn if the configured Auto-Time cap is
        // below the estimated need. The worker watchdog stops safely, but the
        // user should know before a long run.
        try {
            var memPlan = await new Promise(function(resolve) {
                if (!bridge.getAutoTimeMemoryPlan) { resolve(null); return; }
                bridge.getAutoTimeMemoryPlan(modelKey, useDemucs, separatorType, demucsModel, function(json) {
                    try { resolve(JSON.parse(json)); } catch (_) { resolve(null); }
                });
                setTimeout(function() { resolve(null); }, 2500);
            });
            if (memPlan && memPlan.low) {
                var memProceed = await new Promise(function(resolve) {
                    $('mem-warning-detail').innerHTML =
                        'Your Auto-Time memory limit is <b>' + memPlan.cap_label + '</b>, but this job is estimated to need about <b>' + memPlan.estimate_label + '</b>. ' +
                        'Auto-Time will reduce its memory use to stay under the limit (fewer CPU threads, and vocal separation may be turned off automatically). ' +
                        'If even that cannot fit, it will stop. The rest of Aria stays safe. ' +
                        'You can raise the limit in Settings &rarr; Lyrics, lower the model, or turn off vocal separation yourself.';
                    var noSepBtn = $('mem-warning-no-sep');
                    if (noSepBtn) noSepBtn.style.display = useDemucs ? '' : 'none';
                    $('mem-warning-cancel').onclick = function() { $('mem-warning-modal').style.display = 'none'; resolve(false); };
                    $('mem-warning-continue').onclick = function() { $('mem-warning-modal').style.display = 'none'; resolve(true); };
                    if (noSepBtn) noSepBtn.onclick = function() {
                        useDemucs = false;
                        var cb = $('auto-time-demucs');
                        if (cb) cb.checked = false;
                        $('mem-warning-modal').style.display = 'none';
                        resolve(true);
                    };
                    $('mem-warning-modal').style.display = 'flex';
                });
                if (!memProceed) {
                    S.whisperRunning = false;
                    $('auto-time-start').disabled = false;
                    $('auto-time-consent').style.display = 'block';
                    $('auto-time-running').style.display = 'none';
                    return;
                }
            }
        } catch (_) {}

        // VRAM pre-flight: refuse models too big for the detected GPU,
        // offering a one-click switch instead of failing minutes into
        // transcription with a raw CUDA out-of-memory traceback. The
        // backend re-checks in run_auto_time as defense in depth.
        var setupStatus = window._lastSetupStatus || null;
        var vramMb = setupStatus ? (setupStatus.vram_mb || 0) : 0;
        var gpuVendor = setupStatus ? (setupStatus.vendor || '') : '';
        var vramFloorsMb = { 'parakeet_0.6B': 2500, 'parakeet_1.1B': 5200, 'qwen3_0.6B': 4000, 'qwen3_1.7B': 8000, 'whisper_small': 2000 };
        var needMb = vramFloorsMb[modelKey] || 0;
        if (gpuVendor && gpuVendor !== 'none' && vramMb > 0 && needMb > vramMb) {
            var bigInfo = ASR_MODELS[modelKey];
            var bigLabel = bigInfo ? bigInfo.label : modelKey;
            var switched = await new Promise(function(resolve) {
                $('vram-warning-detail').innerHTML = '<b>' + bigLabel + '</b> needs about ' + (needMb / 1024).toFixed(1)
                    + ' GB of VRAM, but your GPU has ' + (vramMb / 1024).toFixed(1)
                    + ' GB. It would fail mid-transcription.';
                $('vram-warning-run').onclick = function() {
                    $('vram-warning-modal').style.display = 'none';
                    resolve(true);
                };
                $('vram-warning-cancel').onclick = function() {
                    $('vram-warning-modal').style.display = 'none';
                    resolve(false);
                };
                $('vram-warning-modal').style.display = 'flex';
            });
            if (!switched) return;
            // Persist the switch via auto-time.js's change handler, then run with it.
            modelKey = 'parakeet_0.6B';
            var selV = $('auto-time-model-select');
            selV.value = modelKey;
            selV.dispatchEvent(new Event('change'));
        }

        console.log('[DBG JS] startAutoTime: setting S.whisperRunning=true, _autoTimeProcessing=true');
        S.whisperRunning = true;
        window._autoTimeProcessing = true;
        $('auto-time-start').disabled = true;
        $('auto-time-consent').style.display = 'none';
    $('auto-time-running').style.display = 'block';
    $('auto-time-status').textContent = 'Starting Auto-Time...';
        $('auto-time-status-detail').textContent = '';
        $('auto-time-elapsed').textContent = '';
        startElapsedTimer();

        var autoTimeStatus = $('auto-time-processing-status');
        if (autoTimeStatus) {
            $('auto-time-processing-status-text').textContent = 'Starting...';
            autoTimeStatus.style.display = 'flex';
        }

        var audioPath = window._nativeAudioPath || (typeof lastAudioFile !== 'undefined' && lastAudioFile && lastAudioFile.path) || '';
        if (!audioPath) {
            audioPath = await new Promise(function(resolve) {
                bridge.getAudioPath(function(p) { resolve(p || ''); });
            });
        }
        if (!audioPath) {
            showToast('No audio file path available. Please load audio via the File menu.');
            S.whisperRunning = false;
            window._autoTimeProcessing = false;
            $('auto-time-start').disabled = false;
            hideAutoTimeModal();
            return;
        }

        window._autoTimeResultCallback = function(jsonStr) {
            try {
                const words = JSON.parse(jsonStr);
                console.log('[DBG JS] result callback: clearing flags, words=' + words.length);
                S.whisperRunning = false;
                window._autoTimeProcessing = false;
                $('auto-time-start').disabled = false;

                var autoTimeStatus = $('auto-time-processing-status');
                if (autoTimeStatus) autoTimeStatus.style.display = 'none';
                $('auto-time-modal').style.display = 'flex';

                var songName = String(audioPath).split(/[\\/]/).pop().replace(/\.[^.]+$/, '') || 'the current track';

                if (!words.length) {
                    console.warn('[aria-player] No words detected from Auto-Time result');
                    bridge.showDesktopNotification('Auto-Time Complete', 'No words were detected for ' + songName);
                    bridge.playSound('pop.wav');
                    hideAutoTimeModal();
                    return;
                }

                S.pendingWhisperResult = words.map(w => ({
                    text: w.word,
                    timestamp: [w.start, w.end],
                    startMs: w.start * 1000,
                    endMs: w.end * 1000,
                }));

                $('auto-time-status').textContent = 'Done!';
                setTimeout(function() {
                    $('auto-time-running').style.display = 'none';
                    $('auto-time-result').style.display = 'block';
                    $('auto-time-result-stats').textContent = words.length + ' words detected';

                    const hasExisting = S.lines.some(l => l.words && l.words.length > 0) || S.lines.some(l => l.text.trim());
                    $('auto-time-align').style.display = hasExisting ? '' : 'none';
                }, 300);
                bridge.showDesktopNotification('Auto-Time Complete', words.length + ' words detected for ' + songName);
                bridge.playSound('pop.wav');
            } catch (e) {
                console.error('[Bridge] Failed to parse Auto-Time result:', e);
                showToast('Failed to parse Auto-Time result: ' + e.message);
                hideAutoTimeModal();
                S.whisperRunning = false;
                window._autoTimeProcessing = false;
                $('auto-time-start').disabled = false;
            }
        };

        if (bridge.isReady()) {
            _onProgressHandler = function(msg) {
                if ($('auto-time-running').style.display !== 'none') {
                    $('auto-time-status-detail').textContent = msg;
                    if (/vocal separation|separating/i.test(msg)) {
                        $('auto-time-status').textContent = 'Separating Vocals...';
                    } else if (/transcri|ASR|subprocess/i.test(msg)) {
                        $('auto-time-status').textContent = 'Transcribing Audio...';
                    } else if (/Step 1/i.test(msg)) {
                        $('auto-time-status').textContent = 'Starting Vocal Separation...';
                    } else if (/Step 2/i.test(msg)) {
                        $('auto-time-status').textContent = 'Starting Transcription...';
                    }
                }
                var autoTimeStatusText = $('auto-time-processing-status-text');
                if (autoTimeStatusText) {
                    var short = msg.replace(/\.\.\./g, '').replace(/Processing chunk \d+\/\d+/, 'Processing audio').trim();
                    if (short.length > 40) short = short.substring(0, 37) + '...';
                    autoTimeStatusText.textContent = short || 'Processing...';
                }
            };
            bridge.onProgress(_onProgressHandler);
        }

        if (!window._autoTimeErrorConnected) {
            window._autoTimeErrorConnected = true;
            _onErrorHandler = function(msg) {
                console.log('[Auto-Time Error]', msg);
                S.whisperRunning = false;
                window._autoTimeProcessing = false;
                stopElapsedTimer();
                $('auto-time-start').disabled = false;
                $('auto-time-status').textContent = 'Error';
                $('auto-time-status-detail').textContent = msg;
                var autoTimeStatus = $('auto-time-processing-status');
                if (autoTimeStatus) autoTimeStatus.style.display = 'none';
                $('auto-time-modal').style.display = 'flex';
                $('auto-time-running').style.display = 'block';
                showToast('Auto-Time processing failed: ' + msg);
                bridge.showDesktopNotification('Auto-Time Failed', String(msg));
                bridge.playSound('pop.wav');
            };
            bridge.onError(_onErrorHandler);
        }

        console.log('[DBG JS] calling bridge.run_auto_time  audioPath=' + audioPath + '  model=' + modelKey + '  separator=' + separatorType);
        bridge.runAutoTime(audioPath, lang, useDemucs, modelKey, demucsModel, separatorType);
    };

    $('auto-time-start').onclick = window.startAutoTime;
})();

export function destroyEditor() {
    stopElapsedTimer();

    if (_onProgressHandler) {
        bridge.offProgress(_onProgressHandler);
        _onProgressHandler = null;
    }
    if (_onErrorHandler) {
        bridge.offError(_onErrorHandler);
        _onErrorHandler = null;
        window._autoTimeErrorConnected = false;
    }
    if (_onDebugLogHandler) {
        bridge.offDebugLog(_onDebugLogHandler);
        _onDebugLogHandler = null;
    }
    if (_bridgeReadyListener) {
        document.removeEventListener('bridge-ready', _bridgeReadyListener);
        _bridgeReadyListener = null;
    }

    if (S.whisperRunning) {
        S.whisperRunning = false;
        window._autoTimeProcessing = false;
    }
    window._autoTimeResultCallback = null;
}

// ── Playback-driven UI rendering ──
//
// Replaces the old `updateDisplay()` poll. Subscribes to the player store
// and pushes position changes into the timeline (active line, indicator,
// word highlights, play-button icons).

let _playbackRenderUnsub = null;
let _lastPos = -1;
let _pendingState = null;
let _rAFId = null;

export function startPlaybackRender() {
    if (_playbackRenderUnsub) return;
    import('./src/player-store.js').then(({ subscribe, getState }) => {
        _playbackRenderUnsub = subscribe(renderFromPlayerState);
        // Render once with current state
        renderFromPlayerState(getState());
    });
}

export function stopPlaybackRender() {
    if (_playbackRenderUnsub) {
        _playbackRenderUnsub();
        _playbackRenderUnsub = null;
    }
    _lastPos = -1;
    _pendingState = null;
    if (_rAFId) { cancelAnimationFrame(_rAFId); _rAFId = null; }
}

function renderFromPlayerState(state) {
    _pendingState = state;
    if (_rAFId) return;
    _rAFId = requestAnimationFrame(() => {
        _rAFId = null;
        const s = _pendingState;
        if (!s) return;
        renderPlaybackFrame(s);
    });
}

function renderPlaybackFrame(state) {
    const pos = state.positionMs;
    if (pos === _lastPos) return;
    _lastPos = pos;

    // Determine all lines currently playing. Foreground (main) lyrics win; if
    // no foreground is active, background-vocal words move the current line.
    const playingIds = new Set();
    let newActiveLineId = null;
    const mainCovers = (line) => {
        const ws = line.words || [];
        const mains = ws.filter(w => w.role !== 'x-bg');
        if (mains.length) {
            const s = Math.min(...mains.map(w => w.startMs));
            const e = Math.max(...mains.map(w => w.endMs));
            return pos >= s && pos < e;
        }
        return !ws.length && pos >= (line.startMs || 0) && pos < line.endMs;
    };
    const wordCovers = (line) => (line.words || []).some(w => pos >= (w.startMs || 0) && pos < (w.endMs || 0));

    const foreground = S.lines.filter(mainCovers);
    if (foreground.length) {
        foreground.forEach(line => playingIds.add(line.id));
        newActiveLineId = foreground[foreground.length - 1].id; // last foreground wins
    } else {
        const bg = S.lines.filter(l => (l.words || []).length && wordCovers(l));
        if (bg.length) {
            bg.forEach(line => playingIds.add(line.id));
            newActiveLineId = bg[bg.length - 1].id;
        } else {
            // Trailing gap: keep the most recently overlapping line playing.
            S.lines.forEach(line => {
                const start = lineMainStartMs(line);
                if (pos >= start && pos < line.endMs) {
                    playingIds.add(line.id);
                    newActiveLineId = line.id;
                }
            });
        }
    }

    // Update every line's track active state and playheads.
    S.lines.forEach(line => {
        const isPlaying = playingIds.has(line.id);
        const te = document.getElementById(`tc-${line.id}`);
        if (te) te.classList.toggle('active', isPlaying);
        const pi = document.getElementById(`pi-${line.id}`);
        const piBg = document.getElementById(`pi-${line.id}-bg`);
        if (isPlaying) {
            const span = Math.max(1, line.endMs - line.startMs);
            const left = ((pos - line.startMs) / span * 100) + '%';
            if (pi) { pi.style.display = 'block'; pi.style.left = left; }
            if (piBg) { piBg.style.display = 'block'; piBg.style.left = left; }
        } else {
            if (pi) pi.style.display = 'none';
            if (piBg) piBg.style.display = 'none';
        }
    });

    // Auto-scroll to the primary active line when it changes.
    if (newActiveLineId !== null && newActiveLineId !== S.prevActiveLineId && state.isPlaying) {
        const te = document.getElementById(`tc-${newActiveLineId}`);
        if (te) {
            const container = document.getElementById('timeline-container');
            if (container) {
                const teRect = te.getBoundingClientRect();
                const cRect = container.getBoundingClientRect();
                const lineH = te.offsetHeight || 40;
                if (teRect.bottom > cRect.bottom - lineH * 2) {
                    container.scrollTop += teRect.bottom - cRect.bottom + lineH * 2;
                }
            }
        }
    }

    S.activeLineId = newActiveLineId;
    S.prevActiveLineId = newActiveLineId;

    // Playback highlight. With per-word timing ON, words in EVERY line whose
    // time span contains the position highlight (overlapping bg vocals from the
    // next/previous line highlight too). With per-word timing OFF, per-word
    // highlighting is turned off and every playing line's full-line box lights
    // up instead.
    const perWord = config.get('per_word_timing', true);
    S.lines.forEach(line => {
        if (perWord) {
            if (!line.words) return;
            line.words.forEach(w => {
                const we = document.getElementById(`w-${w.id}`);
                if (we && typeof w.startMs === 'number' && typeof w.endMs === 'number') {
                    we.classList.toggle('active', S.isWordHighlightEnabled && pos >= w.startMs && pos < w.endMs);
                }
            });
        } else {
            const box = document.getElementById(`w-pl-${line.id}`);
            if (box) {
                box.classList.toggle('active', S.isWordHighlightEnabled && playingIds.has(line.id));
            }
        }
    });

    // Update per-track play buttons
    document.querySelectorAll('.track-play-btn').forEach(btn => {
        const tr = btn.closest('.timeline-track');
        if (!tr) return;
        const lineId = Number(tr.id.replace('tc-', ''));
        const icon = btn.querySelector('i');
        if (!icon) return;
        if (lineId === S.activeLineId && state.isPlaying) {
            icon.className = 'fas fa-stop';
            icon.style.fontSize = '9px';
            icon.style.marginLeft = '0';
        } else {
            icon.className = 'fas fa-play';
            icon.style.fontSize = '9px';
            icon.style.marginLeft = '1px';
        }
    });
}

// Auto-start when the editor section is first activated
if (typeof window !== 'undefined') {
    document.addEventListener('DOMContentLoaded', () => {
        // Defer to give other modules time to import
        setTimeout(() => {
            try { startPlaybackRender(); } catch (e) { console.warn('[init] startPlaybackRender failed', e); }
        }, 0);
    });
}
