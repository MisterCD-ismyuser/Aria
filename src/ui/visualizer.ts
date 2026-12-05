// visualizer.ts - Core visualizer engine
// Manages Three.js renderer, scene, camera, Web Audio API, and dual audio sync

import * as THREE from 'three';
import { getState } from '../player/store.js';
import { get as configGet, set as configSet } from '../../config.js';
import { localUrl } from './shared.js';

// Visualizer imports
import Tricentric from './visualizers/Tricentric.js';
import Iris from './visualizers/Iris.js';
import Fracture from './visualizers/Fracture.js';
import Siphon from './visualizers/Siphon.js';
import Silk from './visualizers/Silk.js';

const VISUALIZERS: Record<string, () => any> = {
    'Tricentric': Tricentric,
    'Iris': Iris,
    'Fracture': Fracture,
    'Siphon': Siphon,
    'Silk': Silk,
};

let audioCtx: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
let barAnalyser: AnalyserNode | null = null; // dedicated analyser for the mini bar
let audioEl: HTMLAudioElement | null = null;
let source: MediaElementAudioSourceNode | null = null;
let renderer: THREE.WebGLRenderer | null = null;
let scene: THREE.Scene | null = null;
let camera: THREE.Camera | null = null;
let activeViz: any = null;
let animFrameId = 0;
let isRunning = false;
let currentVizName = 'Iris';
let currentFilePath = '';
let currentPort = 0;
let cameraEnabled = false;

// Canvas 2D fallback for browsers without WebGL (some Firefox setups, VMs).
let fallbackCanvas: HTMLCanvasElement | null = null;
let fallbackCtx: CanvasRenderingContext2D | null = null;
let _fallbackData: Uint8Array | null = null;
let _fallbackLevels: number[] = [];

let _renderCount = 0;
let _bgClearColor: THREE.Color | null = null;

function _perf(label: string, start: number): void {
    console.log(`[aria-player][VizPerf] ${label}: ${(performance.now() - start).toFixed(1)}ms`);
}
let _radioMode = false;
let _cdMode = false;
let _cdStreamUrl = '';
let _cdShouldPlay = false;
let _cdStartSec = 0;
let _wavFallback = false;
let _pageInitialized = false;

// ── Watchdog / self-heal ──
let _lastFrameWall = 0;             // last rAF frame timestamp (performance.now)
let _renderErrors = 0;              // consecutive render-loop exceptions
let _silenceTicks = 0;              // consecutive watchdog ticks with silence
let _watchdogTimer: ReturnType<typeof setInterval> | null = null;
let _radioStreamUrl = '';           // original stream URL for radio hard-restart
let _restartTimes: number[] = [];   // hard/soft restart timestamps (storm guard)

function applyVizBgColor(): void {
    if (!renderer) return;
    const bgMode = configGet(`visualizer_bg_${currentVizName}`, 'black') as string;
    const bgSelect = document.getElementById('visualizer-bg-select') as HTMLSelectElement;
    const bgColorInput = document.getElementById('visualizer-bg-color') as HTMLInputElement;

    // Sync UI
    if (bgSelect) bgSelect.value = bgMode === 'black' || bgMode === 'theme' || bgMode === 'custom' ? bgMode : 'custom';
    if (bgColorInput) {
        bgColorInput.style.display = bgMode === 'custom' ? '' : 'none';
        if (bgMode === 'custom') bgColorInput.value = configGet(`visualizer_bg_color_${currentVizName}`, '#000000') as string;
    }

    let color: string;
    if (bgMode === 'theme') {
        color = getComputedStyle(document.documentElement).getPropertyValue('--bg-dark').trim() || '#050e15';
    } else if (bgMode === 'custom') {
        color = configGet(`visualizer_bg_color_${currentVizName}`, '#000000') as string;
    } else {
        color = '#000000';
    }

    _bgClearColor = new THREE.Color(color);
    renderer.setClearColor(_bgClearColor, 1);
}

// View object passed to visualizers (mimics Vissonance's View)
const view = {
    scene: null as THREE.Scene | null,
    camera: null as THREE.Camera | null,
    renderer: null as THREE.WebGLRenderer | null,
    container: null as HTMLElement | null,
    useOrthographicCamera() {
        if (!view.container) return;
        const w = view.container.clientWidth || window.innerWidth;
        const h = view.container.clientHeight || window.innerHeight;
        camera = new THREE.OrthographicCamera(-w / 2, w / 2, h / 2, -h / 2, 0.1, 1000);
        camera.position.z = 100;
        view.camera = camera;
    },
    usePerspectiveCamera() {
        camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 1000);
        camera.position.z = 100;
        view.camera = camera;
    }
};

function cleanupAudio(): void {
    if (audioEl) {
        audioEl.pause();
        audioEl.src = '';
        audioEl = null;
    }
    if (source) {
        try { source.disconnect(); } catch (_) {}
        source = null;
    }
    if (audioCtx) {
        audioCtx.close().catch(() => {});
        audioCtx = null;
    }
    analyser = null;
    barAnalyser = null;
}

function safeResume(ctx: AudioContext | null): void {
    if (ctx && ctx.state !== 'closed') {
        ctx.resume().catch(() => {});
    }
}

function safeSuspend(ctx: AudioContext | null): void {
    if (ctx && ctx.state !== 'closed') {
        ctx.suspend().catch(() => {});
    }
}

function initAudioSource(filePath: string, port: number): void {
    if (_cdMode) return;
    _radioMode = false;
    _cdMode = false;
    cleanupAudio();
    _ensureWatchdog();

    audioEl = new Audio();
    audioEl.crossOrigin = 'anonymous';
    // DO NOT mute/volume-0 the HTML element - Qt WebEngine skips decoding for silent elements.
    // Silence is handled in the Web Audio graph via GainNode (see below).

    const demoAudio = (window as any).__ARIA_DEMO_AUDIO__ as string | undefined;
    if (demoAudio) (window as any).__ariaVizAudioEl = audioEl;

    // Load the current track through the same local URL helper the demo player
    // uses. This works for the desktop app (relative to its HTTP origin) and for
    // the static demo (under /demo/local).
    if (filePath) {
        audioEl.src = new URL(localUrl(filePath), window.location.href).toString();
    }

    audioEl.addEventListener('error', function onAudioError() {
        // Don't let a stale music-element error tear down radio/CD playback.
        if (_radioMode || _cdMode) return;
        if (demoAudio) return;
        if (!_wavFallback) {
            _wavFallback = true;
            cleanupAudio();
            initAudioSource(filePath, port);
        }
    });

    // Delay Web Audio chain creation until audio is buffered (canplay).
    // Creating createMediaElementSource before canplay can cause silent failure
    // in Chromium/Qt WebEngine where the graph never produces FFT data.
    audioEl.addEventListener('canplay', function onCanPlay() {
        audioEl?.removeEventListener('canplay', onCanPlay);

        // Build chain AFTER audio is ready
        audioCtx = new AudioContext();
        source = audioCtx.createMediaElementSource(audioEl!);

        // Main analyser for full-page visualizer
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.8;
        source.connect(analyser);

        // Dedicated analyser for the mini bar - independent fftSize, no cross-interference
        barAnalyser = audioCtx.createAnalyser();
        barAnalyser.fftSize = 256;
        barAnalyser.smoothingTimeConstant = demoAudio ? 0.9 : 0.8;
        source.connect(barAnalyser);
        if (demoAudio) analyser.smoothingTimeConstant = 0.9;

        // Demo fallback: feed the analyser a soft synthetic chord while the
        // real audio is paused or blocked by autoplay, so the 3D presets keep
        // moving instead of showing an empty scene.
        if (demoAudio && audioCtx && audioEl) {
            const tone = audioCtx.createGain();
            tone.gain.value = 1;
            const lfo = audioCtx.createOscillator();
            lfo.frequency.value = 0.55;
            const lfoAmount = audioCtx.createGain();
            lfoAmount.gain.value = 0.45;
            lfo.connect(lfoAmount);
            lfoAmount.connect(tone.gain);
            lfo.start();
            [110, 164.81, 220, 329.63].forEach((f, i) => {
                const osc = audioCtx!.createOscillator();
                osc.type = i % 2 ? 'triangle' : 'sine';
                osc.frequency.value = f;
                osc.connect(tone);
                osc.start();
            });
            const driver = audioCtx.createGain();
            driver.gain.value = 0.35;
            tone.connect(driver);
            driver.connect(analyser);
            driver.connect(barAnalyser);
            const syncDriver = () => {
                if (!audioCtx) return;
                driver.gain.setTargetAtTime(audioEl && !audioEl.paused ? 0 : 0.35, audioCtx.currentTime, 0.05);
            };
            audioEl.addEventListener('play', syncDriver);
            audioEl.addEventListener('pause', syncDriver);
            syncDriver();
        }

        // Silence output in the graph (analyser reads FFT before the gain node).
        // Must NOT silence at the HTML element - Qt WebEngine skips decoding for muted/zero-volume elements.
        const silenceGain = audioCtx.createGain();
        silenceGain.gain.value = 0;
        analyser.connect(silenceGain);
        silenceGain.connect(audioCtx.destination);
        // (Re)build the preset with this NEW analyser. First load: activeViz is
        // null. Song change: the old preset holds the orphaned analyser, so it
        // MUST be rebuilt or the visualizer freezes on the dead node.
        rebuildViz();

        // Sync position
        const state = getState();
        const target = state.positionMs / 1000;
        if (target > 0 && audioEl) {
            audioEl.currentTime = target;
        }

        // Start playing if player is playing
        if (state.isPlaying) {
            safeResume(audioCtx);
            audioEl!.play().catch(() => {});
            if (!isRunning) {
                isRunning = true;
                renderLoop();
            }
        }
    }, { once: true });
}

// Creating the very first WebGL context can race the GPU process on some
// Wayland/AMD setups — the visualizer comes up black until a reload. Retry a
// few times (with a short delay) before concluding there's no GPU.
async function createRendererWithRetry(
    params: THREE.WebGLRendererParameters,
    attempts = 6,
    delayMs = 250,
): Promise<THREE.WebGLRenderer | null> {
    for (let i = 0; i < attempts; i++) {
        try {
            return new THREE.WebGLRenderer(params);
        } catch (e) {
            if (i === attempts - 1) {
                console.warn('[visualizer] WebGL unavailable after retries:', e);
                return null;
            }
            await new Promise((res) => setTimeout(res, delayMs));
        }
    }
    return null;
}

/** Demo-only analyser stand-in. Gives the 3D presets musical-looking data
 *  even when the audio file is blocked by autoplay or missing. */
function makeDemoAnalyser(): AnalyserNode {
    let fftSize = 2048;
    const fake: any = {
        minDecibels: -100,
        maxDecibels: -30,
        smoothingTimeConstant: 0.85,
        get fftSize() { return fftSize; },
        set fftSize(v: number) { fftSize = Math.max(32, Number(v) || 2048); },
        get frequencyBinCount() { return fftSize / 2; },
        getByteFrequencyData(arr: Uint8Array) {
            const t = performance.now() / 1000;
            const n = Math.max(1, arr.length);
            for (let i = 0; i < arr.length; i++) {
                const f = i / n;
                const bass = Math.exp(-f * 9) * (0.55 + 0.45 * Math.sin(t * 1.7));
                const mids = Math.exp(-Math.pow((f - 0.22) * 6, 2)) * (0.5 + 0.5 * Math.sin(t * 2.3 + 1.1));
                const highs = Math.exp(-Math.pow((f - 0.6) * 9, 2)) * (0.4 + 0.6 * Math.sin(t * 3.4 + 2.2));
                const v = (bass * 185 + mids * 120 + highs * 70) * (0.72 + 0.28 * Math.sin(t * 5.1 + i * 0.17));
                arr[i] = Math.max(0, Math.min(255, v));
            }
        },
        getByteTimeDomainData(arr: Uint8Array) {
            const t = performance.now() / 1000;
            for (let i = 0; i < arr.length; i++) {
                const p = i / Math.max(1, arr.length);
                arr[i] = Math.max(0, Math.min(255, 128 + 44 * Math.sin(p * Math.PI * 10 + t * 4.2) * Math.sin(t * 1.9)));
            }
        },
        getFloatFrequencyData(arr: Float32Array) {
            for (let i = 0; i < arr.length; i++) arr[i] = -100 + 70 * (0.5 + 0.5 * Math.sin(performance.now() / 1000 + i * 0.1));
        }
    };
    return fake as AnalyserNode;
}

function ensureDemoAnalyser(): void {
    if (!(window as any).__ARIA_DEMO_AUDIO__ || analyser || !scene) return;
    if (!vizSectionVisible()) return;
    analyser = makeDemoAnalyser();
    rebuildViz();
}

function removeFallbackCanvas(): void {
    if (fallbackCanvas) fallbackCanvas.parentElement?.removeChild(fallbackCanvas);
    fallbackCanvas = null;
    fallbackCtx = null;
    _fallbackData = null;
    _fallbackLevels = [];
}

function resizeFallbackCanvas(container: HTMLElement): void {
    if (!fallbackCanvas || !fallbackCtx) return;
    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;
    const dpr = window.devicePixelRatio || 1;
    fallbackCanvas.width = Math.max(1, Math.round(w * dpr));
    fallbackCanvas.height = Math.max(1, Math.round(h * dpr));
    fallbackCanvas.style.width = '100%';
    fallbackCanvas.style.height = '100%';
    fallbackCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function setupFallbackCanvas(container: HTMLElement): void {
    removeFallbackCanvas();
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText = 'display:block;width:100%;height:100%;';
    container.innerHTML = '';
    container.appendChild(canvas);
    fallbackCanvas = canvas;
    fallbackCtx = canvas.getContext('2d');
    resizeFallbackCanvas(container);
}

function renderFallbackVisualizer(): void {
    if (!fallbackCanvas || !fallbackCtx) return;
    // The container can still be hidden when the renderer is first set up.
    // Adopt its real size as soon as it has one.
    const parent = fallbackCanvas.parentElement as HTMLElement | null;
    if (parent) {
        const cw = parent.clientWidth || window.innerWidth;
        const ch = parent.clientHeight || window.innerHeight;
        const dpr = window.devicePixelRatio || 1;
        if (cw > 1 && ch > 1 &&
            (fallbackCanvas.width !== Math.round(cw * dpr) ||
             fallbackCanvas.height !== Math.round(ch * dpr))) {
            resizeFallbackCanvas(parent);
        }
    }
    const w = fallbackCanvas.clientWidth || fallbackCanvas.width;
    const h = fallbackCanvas.clientHeight || fallbackCanvas.height;
    if (w <= 1 || h <= 1) return;

    const bars = 64;
    if (_fallbackLevels.length !== bars) _fallbackLevels = new Array(bars).fill(0);
    const useSynthetic = !analyser || !audioEl || audioEl.paused;
    if (!useSynthetic && analyser) {
        if (_fallbackData === null || _fallbackData.length !== analyser.frequencyBinCount) {
            _fallbackData = new Uint8Array(analyser.frequencyBinCount);
        }
        analyser.getByteFrequencyData(_fallbackData);
        const usable = Math.max(1, Math.floor(_fallbackData.length * 0.66));
        for (let i = 0; i < bars; i++) {
            const start = Math.floor((i / bars) * usable);
            const end = Math.max(start + 1, Math.floor(((i + 1) / bars) * usable));
            let sum = 0;
            for (let j = start; j < end; j++) sum += _fallbackData[j];
            const target = sum / (end - start) / 255;
            _fallbackLevels[i] = _fallbackLevels[i] * 0.82 + target * 0.18;
        }
    } else {
        // Keep the demo alive even before the browser lets audio start.
        const t = performance.now() / 1000;
        for (let i = 0; i < bars; i++) {
            const base = 0.20 + 0.14 * Math.sin(t * 1.6 + i * 0.35) + 0.07 * Math.sin(t * 3.1 + i * 0.9);
            const pulse = Math.pow(Math.max(0, Math.sin(t * Math.PI * 2 * 1.3)), 8) * 0.20 * Math.exp(-i / 18);
            const target = Math.max(0.03, base + pulse);
            _fallbackLevels[i] = _fallbackLevels[i] * 0.9 + target * 0.1;
        }
    }

    const ctx = fallbackCtx;
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#66b3ff';
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg-dark').trim() || '#050e15';
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    const gap = Math.max(2, (w / bars) * 0.28);
    const barW = (w - gap * (bars + 1)) / bars;
    const baseY = h * 0.82;
    const grad = ctx.createLinearGradient(0, baseY, 0, h * 0.1);
    grad.addColorStop(0, accent);
    grad.addColorStop(1, 'rgba(255,255,255,0.15)');
    ctx.fillStyle = grad;
    ctx.shadowColor = accent;
    ctx.shadowBlur = 14;
    for (let i = 0; i < bars; i++) {
        const bh = Math.min(h * 0.72, Math.max(0.015, _fallbackLevels[i]) * h * 0.9);
        const x = gap + i * (barW + gap);
        ctx.fillRect(x, baseY - bh, barW, bh);
        ctx.globalAlpha = 0.12;
        ctx.fillRect(x, baseY, barW, bh * 0.35);
        ctx.globalAlpha = 1;
    }
    ctx.shadowBlur = 0;
    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.5;
    ctx.fillRect(gap, baseY, w - gap * 2, 1);
    ctx.globalAlpha = 1;
}

function resizeRenderer(container: HTMLElement): void {
    if (fallbackCanvas) {
        resizeFallbackCanvas(container);
        return;
    }
    if (!renderer) return;
    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;
    renderer.setSize(w, h);
    if (camera && (camera as any).isPerspectiveCamera) {
        (camera as THREE.PerspectiveCamera).aspect = w / h;
        (camera as THREE.PerspectiveCamera).updateProjectionMatrix();
    }
}

async function setupRenderer(container: HTMLElement): Promise<void> {
    const started = performance.now();
    if (renderer) {
        if (renderer.domElement.parentElement === container) {
            resizeRenderer(container);
            _perf('setupRenderer reused', started);
            return;
        }
        renderer.dispose();
        const oldCanvas = container.querySelector('canvas');
        if (oldCanvas) container.removeChild(oldCanvas);
    }
    if (fallbackCanvas && fallbackCanvas.parentElement === container) {
        resizeFallbackCanvas(container);
        _perf('setupRenderer fallback reused', started);
        return;
    }

    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;

    removeFallbackCanvas();
    const r = await createRendererWithRetry({ antialias: true });
    if (!r) {
        // No WebGL available (some Firefox setups, VMs, llvmpipe). Use a
        // Canvas 2D spectrum so the visualizer still works.
        renderer = null;
        scene = null;
        camera = null;
        view.scene = null;
        view.renderer = null;
        view.camera = null;
        view.container = container;
        setupFallbackCanvas(container);
        _perf('setupRenderer fallback', started);
        return;
    }
    renderer = r;
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.setSize(w, h);
    renderer.setClearColor(0x000000, 1);
    container.appendChild(renderer.domElement);

    scene = new THREE.Scene();
    view.scene = scene;
    view.renderer = renderer;
    view.container = container;

    view.usePerspectiveCamera();
    applyVizBgColor();
    _perf('setupRenderer created', started);
}

function ensureVizCreated(): void {
    // Create the active preset once BOTH the renderer (scene) and the audio
    // analyser exist. Either can become ready first — scene from the async
    // WebGL setup, analyser from the audio 'canplay' event — so this is called
    // from every completion path. Without it, when a ready-signal arrives
    // before the other, the preset is never created and the visualizer stays
    // black until the user switches presets.
    if (!scene || !analyser || activeViz) return;
    if (!_radioMode && !_cdMode && !currentFilePath && !(window as any).__ARIA_DEMO_AUDIO__) return;
    switchVisualizer(currentVizName);
}

function rebuildViz(): void {
    // Force (re)creation of the active preset with the CURRENT analyser. Used
    // when the audio graph is rebuilt (song change): initAudioSource() makes a
    // new analyser, orphaning the one the existing preset captured in
    // switchVisualizer(). Without this the preset reads a dead node and the
    // visualizer freezes until the user switches presets.
    if (!scene || !analyser) return;
    if (!_radioMode && !_cdMode && !currentFilePath && !(window as any).__ARIA_DEMO_AUDIO__) return;
    switchVisualizer(currentVizName);
}

function switchVisualizer(name: string): void {
    if (!scene || !analyser) {
        return;
    }
    const started = performance.now();

    // Destroy current
    if (activeViz) {
        activeViz.destroy();
        activeViz = null;
    }

    // Create new
    const factory = VISUALIZERS[name];
    if (!factory) return;

    activeViz = factory();
    activeViz.init({ analyser, hasNewSong: true }, view);
    activeViz.make();
    currentVizName = name;
    configSet('visualizer_preset', name);
    // Re-apply bg color after preset init (some presets override clear color)
    applyVizBgColor();

    // Reset hasNewSong after first render
    setTimeout(() => {
        if (activeViz) activeViz.init({ analyser, hasNewSong: false }, view);
    }, 100);
    _perf(`switchVisualizer ${name}`, started);
}

function renderLoop(): void {
    if (!isRunning) return;
    _lastFrameWall = performance.now();

    // Belt-and-suspenders: if the audio element reports paused (e.g. the
    // user paused via the MPRIS widget, which only touches the audio
    // service, not the visualizer's audioEl), stop the render loop. This
    // is the actual fix for "pausing from the MPRIS widget only pauses
    // the global visualizer" - the visualizer's audioEl is a separate
    // HTMLAudioElement from the audio service's mpv, and they can
    // desync on pause. Guarding on audioEl.paused keeps the visualizer
    // animation in lockstep with the audio.
    if (audioEl && audioEl.paused) {
        isRunning = false;
        return;
    }

    try {
        if (!renderer && fallbackCtx) {
            renderFallbackVisualizer();
            _renderCount++;
        } else if (activeViz && analyser) {
            activeViz.render();
            _renderCount++;
        }

        if (renderer && scene && camera) {
            // Ensure canvas clears with our bg color before each frame
            renderer.autoClearColor = true;
            if (_bgClearColor) renderer.setClearColor(_bgClearColor, 1);
            renderer.render(scene, camera);
        }
    } catch (e) {
        // A throwing preset must never kill the loop permanently. Log the
        // first error, and after repeated failures re-create the preset to
        // clear any corrupted state. The frame is still scheduled below.
        _renderErrors++;
        if (_renderErrors === 1) console.log('[visualizer] render error:', e);
        if (_renderErrors >= 3) {
            console.log('[visualizer] repeated render errors, recreating preset');
            _renderErrors = 0;
            try { switchVisualizer(currentVizName); } catch (_) {}
        }
    }

    animFrameId = requestAnimationFrame(renderLoop);
}

// ── Watchdog / self-heal ─────────────────────────────────────────────
// Both visualizers read analysers fed by the single audioEl + AudioContext
// in this module, so a dead feed freezes the full-page viz AND the mini bar
// at once. This watchdog detects that (silence while playback is expected)
// and rebuilds the feed, plus restarts a stalled full-page render loop.

function vizSectionVisible(): boolean {
    const el = document.getElementById('section-visualizer');
    return !!el && el.style.display !== 'none';
}

function playbackExpected(): boolean {
    if (_radioMode || _cdMode) return !!(audioEl && !audioEl.paused);
    return !!getState().isPlaying;
}

function analyserSilent(): boolean {
    if (!analyser) return false;
    const data = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(data);
    for (let i = 0; i < data.length; i++) {
        if (data[i] > 0) return false;
    }
    return true;
}

function recordRestart(): number {
    const now = Date.now();
    _restartTimes = _restartTimes.filter(t => now - t < 30000);
    _restartTimes.push(now);
    return _restartTimes.length;
}

function softRestartVisualizer(): void {
    if (recordRestart() > 3) {
        console.log('[visualizer] too many restarts, giving up for now');
        return;
    }
    console.log('[visualizer] render loop stalled, soft restarting');
    stopVisualizer();
    startVisualizer();
}

function hardRestartVisualizer(): void {
    if (recordRestart() > 3) {
        console.log('[visualizer] too many restarts, giving up for now');
        return;
    }
    console.log('[visualizer] audio feed dead, re-initializing source');
    if (_radioMode) {
        loadVisualizerRadio(_radioStreamUrl, currentPort);
    } else if (_cdMode && _cdStreamUrl) {
        initCdAudioSource(_cdStreamUrl);
    } else if (currentFilePath) {
        loadVisualizerTrack(currentFilePath, currentPort);
    }
}

function watchdogTick(): void {
    if (!audioEl || !analyser) return;
    if (!playbackExpected()) return;

    // Full-page loop liveness (only when the page is visible)
    if (vizSectionVisible() && isRunning && _lastFrameWall
        && (performance.now() - _lastFrameWall > 2000)) {
        softRestartVisualizer();
        return;
    }

    // Shared audio-feed health
    if (analyserSilent()) {
        _silenceTicks++;
        if (_silenceTicks >= 5) {
            _silenceTicks = 0;
            hardRestartVisualizer();
        }
    } else {
        _silenceTicks = 0;
    }
}

function _ensureWatchdog(): void {
    if (_watchdogTimer) return;
    _watchdogTimer = setInterval(watchdogTick, 1000);
}

/** Ensure audio is loaded and playing if the player is active */
function syncToPlayerState(): void {
    // Don't override radio/CD audio pipeline
    if (_radioMode || _cdMode) return;

    const demoAudio = (window as any).__ARIA_DEMO_AUDIO__;
    const state = getState();
    const track = state.track;

    if (!track || !track.path) return;

    // If no audio loaded yet, or track changed, load it
    if (!audioEl || currentFilePath !== track.path) {
        import('../../bridge.js').then(bridge => {
            bridge.getHttpPort().then((port: number) => {
                if (!port) return;
                loadVisualizerTrack(track.path, port);
            });
        });
        return;
    }

    // Sync position with the player (the demo has a silent copy of the track)
    if (audioEl) {
        const target = state.positionMs / 1000;
        if (Math.abs(audioEl.currentTime - target) > 0.5) {
            audioEl.currentTime = target;
        }
    }

    // Sync play/pause state
    if (state.isPlaying && audioEl && audioCtx) {
        safeResume(audioCtx);
        audioEl.play().catch(() => {});
        if (!isRunning) {
            isRunning = true;
            renderLoop();
        }
    } else if (state.isPaused && audioEl) {
        audioEl.pause();
        // Suspend the AudioContext so the analyser doesn't keep producing
        // FFT data while paused - otherwise the visualizer keeps animating
        // from the last-buffered frame, which looks like it's still playing.
        safeSuspend(audioCtx);
    }

    // If the renderer is ready but no visualizer is active, create one
    // (handles the case where track loaded before the renderer was set up)
    ensureVizCreated();

    // Ensure audio is playing if the player says it should be
    if (state.isPlaying && audioEl && audioCtx) {
        if (audioEl.paused) {
            safeResume(audioCtx);
            audioEl.play().catch(() => {});
        }
        if (!isRunning) {
            isRunning = true;
            renderLoop();
        }
    }
}

// ── Public API ──

export function initVisualizerPage(): void {
    const started = performance.now();
    const container = document.getElementById('visualizer-page-canvas');
    const controls = document.getElementById('visualizer-page-controls');
    const select = document.getElementById('visualizer-page-select') as HTMLSelectElement;

    if (!container) return;

    // Demo mode: if no track is loaded yet, feed the presets synthetic data so
    // the page still comes to life.
    if ((window as any).__ARIA_DEMO_AUDIO__) {
        setTimeout(ensureDemoAnalyser, 300);
    }

    const savedPreset = configGet('visualizer_preset', 'Iris');
    currentVizName = savedPreset;
    if (select) select.value = savedPreset;

    if (renderer && renderer.domElement.parentElement === container) {
        resizeRenderer(container);
        ensureVizCreated();
        if ((_radioMode || _cdMode) && scene && analyser && !isRunning) {
            isRunning = true;
            renderLoop();
        }
        _perf('initVisualizerPage reuse', started);
    } else {
        void setupRenderer(container).then(() => {
            ensureVizCreated();
            if ((_radioMode || _cdMode) && scene && analyser && !isRunning) {
                isRunning = true;
                renderLoop();
            }
            if ((window as any).__ARIA_DEMO_AUDIO__ && !isRunning) {
                isRunning = true;
                renderLoop();
            }
            if ((window as any).__ARIA_DEMO_AUDIO__) {
                setTimeout(ensureDemoAnalyser, 250);
            }
            _perf('initVisualizerPage setup promise', started);
        });
    }

    if (!_pageInitialized) {
        _pageInitialized = true;

        container.addEventListener('click', function resumeAudioCtx() {
            if (audioCtx?.state === 'suspended') {
                safeResume(audioCtx);
            }

        });

        container.addEventListener('dblclick', () => {
            import('./fullscreen-mode.ts').then(m => m.toggleFullscreen());
        });

        if (select) {
            select.addEventListener('change', () => {
                switchVisualizer(select.value);
            });
        }

        const bgSelect = document.getElementById('visualizer-bg-select') as HTMLSelectElement;
        const bgColorInput = document.getElementById('visualizer-bg-color') as HTMLInputElement;
        if (bgSelect) {
            bgSelect.addEventListener('change', () => {
                configSet(`visualizer_bg_${currentVizName}`, bgSelect.value);
                if (bgColorInput) bgColorInput.style.display = bgSelect.value === 'custom' ? '' : 'none';
                applyVizBgColor();
            });
        }
        if (bgColorInput) {
            bgColorInput.addEventListener('input', () => {
                configSet(`visualizer_bg_color_${currentVizName}`, bgColorInput.value);
                applyVizBgColor();
            });
        }

        new MutationObserver(() => applyVizBgColor()).observe(document.documentElement, {
            attributes: true, attributeFilter: ['style']
        });

        loadCameraState();
        const cameraToggle = document.getElementById('viz-camera-toggle') as HTMLInputElement;
        if (cameraToggle) {
            cameraToggle.checked = cameraEnabled;
            cameraToggle.addEventListener('change', () => {
                toggleCamera();
            });
        }

        let _vizIdleTimeout: ReturnType<typeof setTimeout> | null = null;
        const showVizUI = () => {
            container.style.cursor = 'default';
            if (controls) controls.style.opacity = '1';
            if (_vizIdleTimeout) clearTimeout(_vizIdleTimeout);
            _vizIdleTimeout = setTimeout(() => {
                container.style.cursor = 'none';
                if (controls) controls.style.opacity = '0';
            }, 3000);
        };
        container.addEventListener('mousemove', showVizUI);
        container.parentElement?.addEventListener('mousemove', showVizUI);
        const hideVizUI = () => {
            if (_vizIdleTimeout) clearTimeout(_vizIdleTimeout);
            container.style.cursor = '';
            if (controls) controls.style.opacity = '0';
        };
        container.addEventListener('mouseleave', hideVizUI);
        container.parentElement?.addEventListener('mouseleave', hideVizUI);

        window.addEventListener('resize', () => resizeRenderer(container));
    }

    requestAnimationFrame(() => resizeRenderer(container));

    syncToPlayerState();
    _perf('initVisualizerPage sync work', started);
    requestAnimationFrame(() => _perf('initVisualizerPage next frame', started));
}

export function loadVisualizerTrack(filePath: string, port: number): void {
    // Don't override the radio/CD audio pipeline (stale track_loaded events can
    // arrive right after a radio station or CD starts).
    if (_radioMode || _cdMode) return;
    if (filePath === currentFilePath && audioEl) return;
    _wavFallback = false;
    currentFilePath = filePath;
    currentPort = port;
    initAudioSource(filePath, port);

    // Hide empty state, show controls
    const emptyState = document.getElementById('visualizer-page-empty');
    if (emptyState) emptyState.style.display = 'none';

    // Start with default visualizer (no-op if scene/analyser not ready yet;
    // the completion paths call ensureVizCreated() when they are).
    ensureVizCreated();

    // Sync to current position and play state
    const state = getState();
    if (audioEl) {
        const target = state.positionMs / 1000;
        if (target > 0) {
            audioEl.currentTime = target;
        }
    }

    if (state.isPlaying) {
        startVisualizer();
    }
}

export function startVisualizer(): void {
    if (!audioEl || !audioCtx) return;

    isRunning = true;
    safeResume(audioCtx);
    audioEl.play().catch(() => {});
    renderLoop();
}

export function stopVisualizer(): void {
    isRunning = false;
    if (animFrameId) {
        cancelAnimationFrame(animFrameId);
        animFrameId = 0;
    }
    // Do NOT pause audioEl - it feeds the analyser for ALL consumers (full-page + mini bar).
    // Play/pause is controlled by onStateChanged based on the player's actual state.
}

export function destroyVisualizer(): void {
    const started = performance.now();
    stopVisualizer();
    if (activeViz) {
        activeViz.destroy();
        activeViz = null;
    }
    removeFallbackCanvas();
    if (renderer) {
        const canvas = renderer.domElement;
        renderer.dispose();
        canvas.parentElement?.removeChild(canvas);
        renderer = null;
    }
    scene = null;
    camera = null;
    view.scene = null;
    view.camera = null;
    view.renderer = null;
    view.container = null;
    cleanupAudio();
    _perf('destroyVisualizer', started);
}

/** Stop the render loop on navigation but keep the compiled scene/preset for reuse. */
export function destroyVisualizerPage(): void {
    const started = performance.now();
    stopVisualizer();
    _perf('destroyVisualizerPage', started);
}

export function syncVisualizer(positionMs: number): void {
    if (!audioEl) return;
    if (!isRunning) return;
    const target = positionMs / 1000;
    // Only seek if drift > 500ms to avoid micro-seeks
    if (Math.abs(audioEl.currentTime - target) > 0.5) {
        audioEl.currentTime = target;
    }
}

export function onPositionChanged(positionMs: number): void {
    syncVisualizer(positionMs);
}

export function onStateChanged(state: string): void {
    // Always try to sync - audioEl may not exist yet if we navigated here before track loaded
    if (!audioEl) {
        // Try to load the current track
        syncToPlayerState();
        return;
    }

    if (state === 'playing') {
        audioCtx?.resume().then(() => {
        });
        audioEl.play().catch(() => {});
        if (!isRunning) {
            isRunning = true;
            renderLoop();
        }
    } else if (state === 'paused') {
        audioEl.pause();
    } else if (state === 'ended') {
        stopVisualizer();
    } else if (state === 'stopped') {
        audioEl.pause();
        stopVisualizer();
    }
}

// ── Radio visualizer support ──

function initRadioAudioSource(streamUrl: string): void {
    _radioMode = true;
    _cdMode = false;
    cleanupAudio();
    _wavFallback = false;
    _ensureWatchdog();

    const el = new Audio();
    audioEl = el;

    el.addEventListener('loadeddata', function onLoadedData() {
        el.removeEventListener('loadeddata', onLoadedData);

        audioCtx = new AudioContext();
        source = audioCtx.createMediaElementSource(el);

        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.8;
        source.connect(analyser);

        barAnalyser = audioCtx.createAnalyser();
        barAnalyser.fftSize = 256;
        barAnalyser.smoothingTimeConstant = 0.8;
        source.connect(barAnalyser);

        const silenceGain = audioCtx.createGain();
        silenceGain.gain.value = 0;
        analyser.connect(silenceGain);
        silenceGain.connect(audioCtx.destination);

        safeResume(audioCtx);
        if (scene && currentVizName) {
            switchVisualizer(currentVizName);
        }
        el.play().catch(() => {});
        if (!isRunning) {
            isRunning = true;
            renderLoop();
        }
    }, { once: true });

    el.src = streamUrl;
}

function initCdAudioSource(proxyUrl: string): void {
    _radioMode = false;
    _cdMode = true;
    cleanupAudio();
    _ensureWatchdog();

    const el = new Audio();
    audioEl = el;
    // Keep the element decodable; silence is applied in the Web Audio graph.
    el.addEventListener('loadeddata', function onCdLoadedData() {
        el.removeEventListener('loadeddata', onCdLoadedData);

        audioCtx = new AudioContext();
        source = audioCtx.createMediaElementSource(el);

        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.8;
        source.connect(analyser);

        barAnalyser = audioCtx.createAnalyser();
        barAnalyser.fftSize = 256;
        barAnalyser.smoothingTimeConstant = 0.8;
        source.connect(barAnalyser);

        const silenceGain = audioCtx.createGain();
        silenceGain.gain.value = 0;
        analyser.connect(silenceGain);
        silenceGain.connect(audioCtx.destination);

        safeResume(audioCtx);
        if (scene && currentVizName) {
            switchVisualizer(currentVizName);
        }
        if (_cdStartSec > 0) {
            try { el.currentTime = _cdStartSec; } catch (_) {}
        }
        if (_cdShouldPlay) {
            el.play().catch(() => {});
        } else {
            el.pause();
        }
        if (!isRunning) {
            isRunning = true;
            renderLoop();
        }
    }, { once: true });
    el.src = proxyUrl;
}

export function loadVisualizerCd(
    streamUrl: string,
    offsetMs: number,
    playing: boolean,
): void {
    _cdShouldPlay = !!playing;
    const base = String(streamUrl || "").trim();
    if (!base) return;
    const start = Math.max(0, Math.floor((Number(offsetMs) || 0) * 176.4));
    const sep = base.includes("?") ? "&" : "?";
    const url = `${base}${sep}start=${start}`;
    _cdStreamUrl = url;
    _cdStartSec = 0;
    currentFilePath = '';
    initCdAudioSource(url);

    const emptyState = document.getElementById('visualizer-page-empty');
    if (emptyState) emptyState.style.display = 'none';
    ensureVizCreated();
}

export function loadVisualizerCdFile(
    fileUrl: string,
    offsetMs: number,
    playing: boolean,
): void {
    _cdShouldPlay = !!playing;
    const url = String(fileUrl || "").trim();
    if (!url) return;
    _cdStreamUrl = url;
    _cdStartSec = Math.max(0, (Number(offsetMs) || 0) / 1000);
    currentFilePath = '';
    initCdAudioSource(url);

    const emptyState = document.getElementById('visualizer-page-empty');
    if (emptyState) emptyState.style.display = 'none';
    ensureVizCreated();
}

export function setVisualizerCdPlaying(playing: boolean): void {
    _cdShouldPlay = !!playing;
    if (!_cdMode || !audioEl || !audioCtx) return;
    if (playing) {
        safeResume(audioCtx);
        if (audioEl.paused) audioEl.play().catch(() => {});
        if (!isRunning) {
            isRunning = true;
            renderLoop();
        }
    } else if (!audioEl.paused) {
        audioEl.pause();
    }
}

export function stopVisualizerCd(): void {
    if (!_cdMode) return;
    _cdMode = false;
    _cdShouldPlay = false;
    _cdStreamUrl = '';
    _cdStartSec = 0;
    stopVisualizer();
    cleanupAudio();
}

export function loadVisualizerRadio(streamUrl: string, port: number): void {
    _radioStreamUrl = streamUrl;
    currentFilePath = '';
    currentPort = port;

    const proxyUrl = `http://127.0.0.1:${port}/radio-proxy?url=${encodeURIComponent(streamUrl)}`;
    initRadioAudioSource(proxyUrl);

    const emptyState = document.getElementById('visualizer-page-empty');
    if (emptyState) emptyState.style.display = 'none';

    switchVisualizer(currentVizName);
}

export function onRadioStateChanged(state: string): void {
    if (!_radioMode) return;

    if (state === 'playing') {
        if (audioEl && audioCtx) {
            audioCtx.resume().catch(() => {});
            audioEl.play().catch(() => {});
            if (!isRunning) {
                isRunning = true;
                renderLoop();
            }
        }
    } else if (state === 'paused') {
        if (audioEl) audioEl.pause();
    } else if (state === 'stopped') {
        _radioMode = false;
        stopVisualizer();
        cleanupAudio();
    }
}

export function setVisualizer(name: string): void {
    if (VISUALIZERS[name]) {
        switchVisualizer(name);
    }
}

export function getAnalyserNode(): AnalyserNode | null {
    return analyser;
}

export function getBarAnalyserNode(): AnalyserNode | null {
    return barAnalyser;
}

export function isVisualizerRunning(): boolean {
    return isRunning;
}

export function getVisualizerNames(): string[] {
    return Object.keys(VISUALIZERS);
}

export function toggleCamera(): boolean {
    if (cameraEnabled) {
        disposeFerroCamera();
        cameraEnabled = false;
    } else {
        if (camera && view.container && (camera as any).isPerspectiveCamera) {
            initFerroCamera(camera as THREE.PerspectiveCamera, view.container);
            cameraEnabled = true;
        }
    }
    configSet('viz_camera_enabled', cameraEnabled);
    return cameraEnabled;
}

export function isCameraEnabled(): boolean {
    return cameraEnabled;
}

export function loadCameraState(): void {
    cameraEnabled = configGet('viz_camera_enabled', false);
}
