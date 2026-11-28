// HillFog.js - Waveform displacement on plane geometry
// Matches the global bar mini visualizer: smooth, bottom-anchored, accent-colored

import * as THREE from 'three';

export default function HillFog() {
    let geometry;
    let analyser;
    let view;
    let scene;
    let plane;
    let prevData = null;
    const SMOOTH = 0.3;

    const vertexShader = [
        'void main() {',
        '    gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );',
        '}'
    ].join('\n');

    const fragmentShader = [
        'uniform vec3 uColor;',
        'void main() {',
        '    gl_FragColor = vec4( uColor.r * 0.9, uColor.g * 0.9, uColor.b * 0.9, 0.7 );',
        '}'
    ].join('\n');

    function getAccentColor() {
        const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
        return new THREE.Color(accent || '#4f8cff');
    }

    return {
        name: 'Hill Fog',
        init(Analyser, View) {
            analyser = Analyser.analyser;
            view = View;
            scene = View.scene;
        },
        make() {
            view.useOrthographicCamera();

            const w = window.innerWidth;
            const h = window.innerHeight;
            const planeH = h * 0.12;
            geometry = new THREE.PlaneGeometry(w, planeH, 127, 1);
            const accent = getAccentColor();
            const material = new THREE.ShaderMaterial({
                uniforms: { uColor: { value: accent } },
                vertexShader,
                fragmentShader,
                transparent: true,
            });
            plane = new THREE.Mesh(geometry, material);
            plane.position.set(0, -h / 2 + planeH / 2, 0);
            scene.add(plane);
        },
        destroy() {
            scene.remove(plane);
        },
        render() {
            analyser.fftSize = 256;
            const bufLen = analyser.frequencyBinCount;
            const data = new Uint8Array(bufLen);
            analyser.getByteTimeDomainData(data);

            if (!geometry) return;

            if (!prevData) {
                prevData = new Uint8Array(data);
            } else {
                for (let i = 0; i < bufLen; i++) {
                    prevData[i] = prevData[i] * (1 - SMOOTH) + data[i] * SMOOTH;
                }
            }

            const posArray = geometry.attributes.position.array;
            const cols = 128;
            const planeH = geometry.parameters.height;
            const count = Math.min(cols, bufLen);
            for (let i = 0; i < count; i++) {
                const y = ((prevData[i] - 128) / 128) * (planeH / 2);
                posArray[i * 3 + 1] = y;
            }
            geometry.attributes.position.needsUpdate = true;
        }
    };
}
