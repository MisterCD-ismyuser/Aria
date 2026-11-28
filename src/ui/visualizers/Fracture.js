// Fracture.js - Fracture visualization with mirrored groups
// Ported from Vissonance (MIT) - jQuery removed

import * as THREE from 'three';
import { getVisualBins, getLoudness, modn } from './Spectrum.js';

export default function Fracture() {
    let group;
    let group2;
    let analyser;
    let view;
    let scene;
    let bufferLength;
    let dataArray;
    let visualArray;
    const fsize = 4096;
    const numBars = 128;
    const numBands = 64;
    const barLen = 150;
    const barGap = 10;
    let lastLoudness = 0;
    const v = numBars * 3 * 2 * 2;
    let spectrum;

    const vertexShader = [
        'varying vec4 pos;',
        'void main() {',
        '    pos = modelViewMatrix * vec4( position, 1.0 );',
        '    gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );',
        '}'
    ].join('\n');

    const fragmentShader = [
        'uniform vec3 col;',
        'varying vec4 pos;',
        'void main() {',
        '    gl_FragColor = vec4( -pos.z/500.0 * col.r, -pos.z/500.0 * col.g, -pos.z/500.0 * col.b, 1 );',
        '}'
    ].join('\n');

    function setUniformColor(groupI, loudness) {
        const h = modn(250 - (loudness * 2.2), 360);
        group.children[groupI].material.uniforms.col.value = new THREE.Color('hsl(' + h + ', 100%, 50%)');
    }

    return {
        name: 'Fracture',
        init(Analyser, View) {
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

            view.renderer.autoClearColor = true;
            view.renderer.setClearColor(new THREE.Color('hsl(0, 0%, 100%)'), 1);

            view.usePerspectiveCamera();
            view.camera.position.y = 0;
            view.camera.position.z = 0;

            let positionZ = 10;

            for (let i = 0; i < numBands; i++) {
                const geometry = new THREE.PlaneGeometry(barLen * 2, 10, (numBars * 2) - 1);
                const uniforms = {
                    col: { value: new THREE.Color('hsl(240, 100%, 50%)') }
                };
                const material = new THREE.ShaderMaterial({
                    uniforms,
                    vertexShader,
                    fragmentShader
                });
                const plane = new THREE.Mesh(geometry, material);
                plane.rotation.x = -Math.PI / 2;
                plane.position.y = -10;
                plane.position.z = positionZ;
                positionZ -= barGap;
                group.add(plane);
            }

            scene.add(group);

            group2 = group.clone();
            group2.rotation.z = Math.PI;
            scene.add(group2);
        },
        destroy() {
            scene.remove(group);
            scene.remove(group2);
            view.renderer.autoClearColor = false;
        },
        render() {
            analyser.getByteFrequencyData(dataArray);
            visualArray = getVisualBins(dataArray, numBars, -200, 1300);
            let loudness = getLoudness(dataArray);
            loudness = (loudness + lastLoudness) / 2;
            view.camera.rotation.z -= (loudness <= 1) ? 0 : (Math.pow((loudness / 8192) + 1, 2) - 1) / 2;
            if (group) {
                group.position.y = (loudness <= 1) ? -10 : -10 + Math.min((loudness / 255) * 20, 9.8);
                group2.position.y = (loudness <= 1) ? 10 : 10 - Math.min((loudness / 255) * 20, 9.8);
                for (let c = 0; c < group.children.length; c++) {
                    group.children[c].position.z += (loudness <= 1) ? 0 : (Math.pow((loudness / 8192) + 1, 2) - 1) * loudness * 1.7;
                    group2.children[c].position.z += (loudness <= 1) ? 0 : (Math.pow((loudness / 8192) + 1, 2) - 1) * loudness * 1.7;
                    if (group.children[c].position.z > 20) {
                        group.children[c].position.z -= numBands * barGap;
                        group2.children[c].position.z -= numBands * barGap;
                    }
                    for (let i = 0; i < visualArray.length; i++) {
                        setUniformColor(c, loudness);
                        if (c % 2 !== 0) {
                            group.children[c].geometry.attributes.position.array[i * 3 + 2] = visualArray[i] / 10;
                            group.children[c].geometry.attributes.position.needsUpdate = true;
                        } else {
                            group.children[c].geometry.attributes.position.array[(v / 2 - 3) - ((numBars * 3) + (i * 3)) + 2 + (numBars * 3)] = visualArray[i] / 10;
                            group.children[c].geometry.attributes.position.needsUpdate = true;
                        }
                    }
                }
            }
            lastLoudness = loudness;
        }
    };
}
