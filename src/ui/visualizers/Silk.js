// Silk.js - Silk visualization with four mirrored groups
// Ported from Vissonance (MIT) - jQuery removed

import * as THREE from 'three';
import { getVisualBins, getLoudness, modn } from './Spectrum.js';

export default function Silk() {
    let group, group2, group3, group4;
    let audioAnalyser;
    let analyser;
    let view;
    let scene;
    let bufferLength;
    let dataArray;
    let visualArray;
    const fsize = 4096;
    const numBars = 512;
    const barGap = 0.12;
    let spectrum;
    let lastLoudness = 0;
    let prevAutoClearColor;
    let prevClearColor;

    const vertexShader = [
        'void main() {',
        '    gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );',
        '}'
    ].join('\n');

    const fragmentShader = [
        'uniform vec3 col;',
        'void main() {',
        '    gl_FragColor = vec4( col.r, col.g, col.b, 1.0 );',
        '}'
    ].join('\n');

    function resetPositions() {
        if (group) {
            for (let i = 0; i < group.children.length; i++) {
                if (group.children[i]) group.children[i].position.y = 0;
                if (group2.children[i]) group2.children[i].position.y = 0;
                if (group3.children[i]) group3.children[i].position.y = 0;
                if (group4.children[i]) group4.children[i].position.y = 0;
            }
        }
    }

    function setUniformColor(groupI, loudness) {
        const h = modn(250 - (loudness * 0.9), 360);
        group.children[groupI].children[0].material.uniforms.col.value = new THREE.Color('hsl(' + h + ', 90%, ' + (100 - Math.min(40, parseInt(loudness))) + '%)');
    }

    return {
        name: 'Silk',
        init(Analyser, View) {
            audioAnalyser = Analyser;
            analyser = Analyser.analyser;
            view = View;
            scene = View.scene;
        },
        make() {
            group = new THREE.Group();
            spectrum = { getVisualBins };
            analyser.fftSize = fsize;
            bufferLength = analyser.frequencyBinCount;
            dataArray = new Uint8Array(bufferLength);

            view.usePerspectiveCamera();
            view.camera.position.x = 0;
            view.camera.position.y = 0;
            view.camera.position.z = 0;

            // Configure existing renderer - do NOT create a new one
            prevAutoClearColor = view.renderer.autoClearColor;
            prevClearColor = view.renderer.getClearColor(new THREE.Color());
            view.renderer.setClearColor(new THREE.Color(0x000000), 1);
            view.renderer.clear();
            view.renderer.autoClearColor = false;

            let posX = 3;
            for (let i = 0; i < numBars; i++) {
                const geometry = new THREE.CircleGeometry(10, 6);
                const uniforms = {
                    col: { value: new THREE.Color('hsl(240, 100%, 50%)') }
                };
                const material = new THREE.ShaderMaterial({
                    uniforms,
                    vertexShader,
                    fragmentShader,
                    side: THREE.DoubleSide
                });

                const circle = new THREE.Mesh(geometry, material);
                circle.position.x = posX;
                circle.position.y = 0;
                circle.position.z = -50;
                posX += barGap;

                const pivot = new THREE.Group();
                pivot.add(circle);
                group.add(pivot);
            }

            scene.add(group);

            group2 = group.clone();
            group2.rotation.z = Math.PI;
            scene.add(group2);

            group3 = group.clone();
            group3.rotation.z = Math.PI;
            scene.add(group3);

            group4 = group.clone();
            scene.add(group4);
        },
        destroy() {
            scene.remove(group);
            scene.remove(group2);
            scene.remove(group3);
            scene.remove(group4);

            // Restore previous renderer settings - do NOT create a new renderer
            view.renderer.autoClearColor = prevAutoClearColor;
            view.renderer.setClearColor(prevClearColor, 0);
        },
        render() {
            if (audioAnalyser.hasNewSong) {
                resetPositions();
            }

            analyser.getByteFrequencyData(dataArray);
            visualArray = getVisualBins(dataArray, numBars, 6, 1300);
            let loudness = getLoudness(dataArray);
            loudness = (loudness + lastLoudness) / 2;
            if (group) {
                for (let i = 0; i < visualArray.length; i++) {
                    const scaleVal = (visualArray[i] <= 1) ? 0.0001 : 4 * Math.log10(1 + (visualArray[i] / 255 / 7));

                    group.children[i].children[0].scale.x = scaleVal;
                    group.children[i].children[0].scale.y = scaleVal;
                    group2.children[i].children[0].scale.x = scaleVal;
                    group2.children[i].children[0].scale.y = scaleVal;
                    group3.children[i].children[0].scale.x = scaleVal;
                    group3.children[i].children[0].scale.y = scaleVal;
                    group4.children[i].children[0].scale.x = scaleVal;
                    group4.children[i].children[0].scale.y = scaleVal;

                    group.children[i].position.y += scaleVal;
                    group2.children[i].position.y += scaleVal;
                    group3.children[i].position.y -= scaleVal;
                    group4.children[i].position.y -= scaleVal;

                    if (group.children[i].position.y > 30 || loudness <= 1) {
                        group.children[i].position.y = 0;
                    }
                    if (group2.children[i].position.y > 30 || loudness <= 1) {
                        group2.children[i].position.y = 0;
                    }
                    if (group3.children[i].position.y < -30 || loudness <= 1) {
                        group3.children[i].position.y = 0;
                    }
                    if (group4.children[i].position.y < -30 || loudness <= 1) {
                        group4.children[i].position.y = 0;
                    }

                    setUniformColor(i, visualArray[i]);
                }
            }
            lastLoudness = loudness;
        }
    };
}
