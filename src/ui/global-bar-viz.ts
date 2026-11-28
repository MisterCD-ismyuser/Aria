// global-bar-viz.ts - Mini visualizer embedded in the global player bar background
// Shares the AnalyserNode from visualizer.ts. Three modes: Hill Fog, Barred, Hill Fog Warped.

import * as THREE from 'three';
import { getBarAnalyserNode } from './visualizer.js';
import { getState } from '../player/store.js';
import { getCdState } from '../player/cd-store.js';
import { get as configGet, set as configSet } from '../../config.js';
import { getVisualBins } from './visualizers/Spectrum.js';

let _modeRetryScheduled = false;
let _webglUnavailable = false;

type VizMode = 'off' | 'hillfog' | 'barred' | 'hillfog-warped';

let renderer: THREE.WebGLRenderer | null = null;
let scene: THREE.Scene | null = null;
let camera: THREE.OrthographicCamera | null = null;
let plane: THREE.Mesh | null = null;
let bars: THREE.Group | null = null;
let animFrameId = 0;
let currentMode: VizMode = 'off';
let container: HTMLElement | null = null;
let barWidth = 0;
const BAR_HEIGHT = 48;
const NUM_BARS = 64;
const WAVEFORM_SEGMENTS = 128;

let _prevHillFogData: Uint8Array | null = null;
const HILLFOG_SMOOTH = 0.3; // 0-1, lower = smoother

// Self-heal: if the render loop ever stalls, restart it. With the try/catch
// in renderLoop this is a safety net only.
let _lastFrameWall = 0;
let _renderErrors = 0;
let _selfHealTimer: ReturnType<typeof setInterval> | null = null;
let _sizeObserver: ResizeObserver | null = null;

function getAccentColor(): THREE.Color {
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    return new THREE.Color(accent || '#4f8cff');
}

const hillFogVertex = [
    'void main() {',
    '    gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );',
    '}'
].join('\n');
const hillFogFrag = [
    'uniform vec3 uColor;',
    'void main() {',
    '    float l = clamp(gl_FragCoord.y / 19.0, 0.0, 1.0);',
    '    gl_FragColor = vec4( uColor.r * l, uColor.g * l, uColor.b * l, 0.7 );',
    '}'
].join('\n');

const barredFrag = [
    'uniform vec3 uColor;',
    'void main() {',
    '    float l = clamp(gl_FragCoord.y / 19.0, 0.0, 1.0);',
    '    gl_FragColor = vec4( uColor.r * l, uColor.g * l, uColor.b * l, 0.8 );',
    '}'
].join('\n');

function buildHillFog(warped: boolean): void {
    if (!scene || !barWidth) return;
    bars?.removeFromParent();
    plane?.removeFromParent();

    const segments = warped ? (WAVEFORM_SEGMENTS - 1) : WAVEFORM_SEGMENTS - 1;
    const geometry = new THREE.PlaneGeometry(barWidth, BAR_HEIGHT, segments, 1);
    const accent = getAccentColor();
    // Warped uses a different accent shade
    const color = warped ? new THREE.Color().copy(accent).multiplyScalar(0.7) : accent;
    const material = new THREE.ShaderMaterial({
        uniforms: { uColor: { value: color } },
        vertexShader: hillFogVertex,
        fragmentShader: hillFogFrag,
        transparent: true,
    });
    plane = new THREE.Mesh(geometry, material);
    plane.position.set(0, 0, 0);
    scene.add(plane);
}

function buildBarred(): void {
    if (!scene || !barWidth) return;
    bars?.removeFromParent();
    plane?.removeFromParent();

    bars = new THREE.Group();
    const barW = Math.max(2, (barWidth / NUM_BARS) - 1);
    const gap = barW + 1;
    const startX = -barWidth / 2 + barW / 2;
    const accent = getAccentColor();

    for (let i = 0; i < NUM_BARS; i++) {
        const geometry = new THREE.PlaneGeometry(barW, 5, 1);
        const material = new THREE.ShaderMaterial({
            uniforms: { uColor: { value: accent } },
            vertexShader: hillFogVertex,
            fragmentShader: barredFrag,
            transparent: true,
        });
        const mesh = new THREE.Mesh(geometry, material);
        mesh.position.x = startX + i * gap;
        // Bar bottom at container bottom: bar geometry spans -2.5..2.5 locally
        mesh.position.y = -BAR_HEIGHT / 2 + 2.5;
        bars.add(mesh);
    }
    scene.add(bars);
}

function rebuildCurrentMode(): void {
    if (!scene || !barWidth) return;
    plane?.removeFromParent();
    bars?.removeFromParent();
    if (currentMode === 'hillfog') buildHillFog(false);
    else if (currentMode === 'barred') buildBarred();
    else if (currentMode === 'hillfog-warped') buildHillFog(true);
}

function resize(): void {
    if (!container || !renderer) return;
    const w = container.clientWidth;
    if (w <= 0) return;
    const oldBarWidth = barWidth;
    barWidth = w;
    renderer.setSize(barWidth, BAR_HEIGHT);
    if (camera) {
        camera.left = -barWidth / 2;
        camera.right = barWidth / 2;
        camera.updateProjectionMatrix();
    }
    // Rebuild geometry if barWidth changed and a mode is active
    // (geometry positions are baked in at creation time based on barWidth)
    if (oldBarWidth !== barWidth && currentMode !== 'off') {
        rebuildCurrentMode();
    }
}

function renderLoop(): void {
    _lastFrameWall = performance.now();
    const analyser = getBarAnalyserNode();
    const playerState = getState();

    if (!analyser || currentMode === 'off') {
        animFrameId = requestAnimationFrame(renderLoop);
        if (renderer && scene && camera) renderer.render(scene, camera);
        return;
    }

    // Keep rendering paused frames too so the last waveform stays visible
    const isRadioActive = document.body.classList.contains('radio-active');
    const cdState = getCdState();
    const cdPlaying = cdState.playerActive && cdState.isPlaying;
    if (!playerState.isPlaying && !isRadioActive && !cdPlaying) {
        animFrameId = requestAnimationFrame(renderLoop);
        if (renderer && scene && camera) renderer.render(scene, camera);
        return;
    }

    try {
        if ((currentMode === 'hillfog' || currentMode === 'hillfog-warped') && plane) {
            const bufLen = analyser.frequencyBinCount;
            const data = new Uint8Array(bufLen);
            analyser.getByteTimeDomainData(data);

            const geom = plane.geometry;
            const posArray = geom.attributes.position.array;

            if (currentMode === 'hillfog') {
                // Smooth Hill Fog - temporal blending
                if (!_prevHillFogData) {
                    _prevHillFogData = new Uint8Array(data);
                } else {
                    for (let i = 0; i < bufLen; i++) {
                        _prevHillFogData[i] = _prevHillFogData[i] * (1 - HILLFOG_SMOOTH) + data[i] * HILLFOG_SMOOTH;
                    }
                }
                const smoothed = _prevHillFogData;
                const cols = WAVEFORM_SEGMENTS;
                const count = Math.min(cols, bufLen);
                for (let i = 0; i < count; i++) {
                    const y = ((smoothed[i] - 128) / 128) * (BAR_HEIGHT / 2);
                    posArray[i * 3 + 1] = y;
                }
            } else {
                // Warped - raw data, displace ALL vertices from 0, no centering
                const totalVerts = geom.attributes.position.count;
                const count = Math.min(totalVerts, bufLen);
                for (let i = 0; i < count; i++) {
                    const y = ((data[i] - 128) / 128) * (BAR_HEIGHT / 2);
                    posArray[i * 3 + 1] = y;
                }
            }
            geom.attributes.position.needsUpdate = true;
        }

        if (currentMode === 'barred' && bars) {
            analyser.fftSize = 4096;
            const bufLen = analyser.frequencyBinCount;
            const data = new Uint8Array(bufLen);
            analyser.getByteFrequencyData(data);
            const visualBins = getVisualBins(data, NUM_BARS, 4, 1300);
            for (let i = 0; i < NUM_BARS; i++) {
                if (i < bars.children.length) {
                    const h = (visualBins[i] / 102) * BAR_HEIGHT;
                    const bar = bars.children[i] as THREE.Mesh;
                    bar.scale.y = Math.max(0.001, h / 5);
                    bar.position.y = -BAR_HEIGHT / 2 + 2.5;
                }
            }
        }
    } catch (e) {
        // A throwing frame must never kill the mini-bar loop permanently.
        _renderErrors++;
        if (_renderErrors === 1) console.log('[bar-viz] render error:', e);
    }

    if (renderer && scene && camera) {
        renderer.render(scene, camera);
    }
    animFrameId = requestAnimationFrame(renderLoop);
}

export function getBarVizState(): VizMode {
    return currentMode;
}

export function cycleBarViz(): VizMode {
    if (_webglUnavailable) return 'off';
    const order: VizMode[] = ['off', 'hillfog', 'barred', 'hillfog-warped'];
    const idx = order.indexOf(currentMode);
    currentMode = order[(idx + 1) % order.length];

    resize();

    if (currentMode === 'off') {
        plane?.removeFromParent();
        bars?.removeFromParent();
    } else if (currentMode === 'hillfog') {
        buildHillFog(false);
    } else if (currentMode === 'barred') {
        buildBarred();
    } else if (currentMode === 'hillfog-warped') {
        buildHillFog(true);
    }
    configSet('bar_viz_mode', currentMode);
    return currentMode;
}

let _initialized = false;

// First WebGL context creation can race the GPU process on some Wayland/AMD
// setups. Retry briefly before disabling the bar visualizer.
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
                console.warn('[bar-viz] WebGL unavailable after retries:', e);
                return null;
            }
            await new Promise((res) => setTimeout(res, delayMs));
        }
    }
    return null;
}

export async function initBarViz(el: HTMLElement): Promise<void> {
    if (_initialized) return;
    _initialized = true;
    container = el;
    barWidth = el.clientWidth;

    const r = await createRendererWithRetry({ alpha: true, antialias: false });
    if (!r) {
        // No WebGL context available (VM, llvmpipe, blocklisted driver,
        // headless). Disable the bar visualizer cleanly instead of throwing.
        _webglUnavailable = true;
        renderer = null;
        return;
    }
    renderer = r;
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.setSize(barWidth, BAR_HEIGHT);
    renderer.setClearColor(0x000000, 0);
    el.appendChild(renderer.domElement);

    scene = new THREE.Scene();
    camera = new THREE.OrthographicCamera(-barWidth / 2, barWidth / 2, BAR_HEIGHT / 2, -BAR_HEIGHT / 2, 0.1, 10);
    camera.position.z = 1;

    window.addEventListener('resize', resize);
    if (typeof ResizeObserver !== 'undefined') {
        _sizeObserver = new ResizeObserver(() => {
            resize();
            rebuildCurrentMode();
        });
        _sizeObserver.observe(el);
    }

    // Resize when fullscreen mode toggles (bar changes from flex child to position:fixed)
    import('./fullscreen-mode.ts').then(m => m.onFullscreenChange(() => resize()));

    // Update viz color when theme changes - rebuild current mode
    new MutationObserver(() => {
        if (currentMode === 'hillfog') buildHillFog(false);
        else if (currentMode === 'hillfog-warped') buildHillFog(true);
        else if (currentMode === 'barred') buildBarred();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });

    rebuildCurrentMode();
    requestAnimationFrame(() => {
        resize();
        rebuildCurrentMode();
    });
    animFrameId = requestAnimationFrame(renderLoop);

    // Self-heal watchdog - reschedule the loop if it ever stalls.
    _selfHealTimer = setInterval(() => {
        if (!_initialized) return;
        if (performance.now() - _lastFrameWall > 3000) {
            console.log('[bar-viz] render loop stalled, restarting');
            animFrameId = requestAnimationFrame(renderLoop);
        }
    }, 3000);
}

export function destroyBarViz(): void {
    if (_selfHealTimer) { clearInterval(_selfHealTimer); _selfHealTimer = null; }
    if (_sizeObserver) { _sizeObserver.disconnect(); _sizeObserver = null; }
    window.removeEventListener('resize', resize);
    if (animFrameId) {
        cancelAnimationFrame(animFrameId);
        animFrameId = 0;
    }
    if (renderer) {
        const el = renderer.domElement;
        if (el && el.parentNode) el.parentNode.removeChild(el);
        renderer.dispose();
        renderer = null;
    }
    if (scene) {
        scene = null;
    }
    camera = null;
    container = null;
    plane = null;
    bars = null;
    _initialized = false;
    currentMode = 'off';
}

/** Call once after config bridge is ready to restore saved mode. */
export function loadBarVizMode(): void {
    if (_webglUnavailable) return;
    if (currentMode !== 'off') return;
    const savedMode = configGet('bar_viz_mode', 'off') as VizMode;
    if (savedMode === 'off') {
        // Config may not be loaded yet - retry when bridge is ready
        if (!_modeRetryScheduled) {
            _modeRetryScheduled = true;
            document.addEventListener('bridge-ready', () => loadBarVizMode(), { once: true });
            // Also retry after a short delay in case bridge-ready already fired
            setTimeout(() => { _modeRetryScheduled = false; loadBarVizMode(); }, 500);
        }
        return;
    }
    currentMode = savedMode;
    resize();
    if (savedMode === 'hillfog') {
        buildHillFog(false);
    } else if (savedMode === 'barred') {
        buildBarred();
    } else if (savedMode === 'hillfog-warped') {
        buildHillFog(true);
    }
    updateBarVizVisibility(true);
    // Sync the visualizer button's active CSS class
    const host = document.getElementById("global-player-bar");
    if (host) {
        host.querySelectorAll<HTMLElement>("#gpb-visualizer, #cdp-bar-visualizer").forEach((btn) => {
            btn.classList.toggle('active', currentMode !== 'off');
            const icon = btn.querySelector('i');
            if (icon) icon.className = currentMode === 'barred' ? 'fas fa-chart-simple' : 'fas fa-wave-square';
        });
    }
    window.dispatchEvent(new CustomEvent("aria:bar-viz-changed", { detail: { mode: currentMode } }));
}

export function updateBarVizVisibility(visible: boolean): void {
    if (container) {
        container.style.opacity = visible ? '1' : '0';
    }
}
