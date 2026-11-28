// Siphon.js - Siphon visualization with cylindrical geometry
// Ported from Vissonance (MIT) - jQuery removed

import * as THREE from 'three';
import { getVisualBins, getLoudness, modn } from './Spectrum.js';

export default function Siphon() {
    let group;
    let analyser;
    let view;
    let scene;
    let bufferLength;
    let dataArray;
    let visualArray;
    const fsize = 4096;
    const numBands = 36;
    const numBars = 128;
    const barLen = 10;
    const barGap = 8;
    let currentBand = 0;
    const v = numBars * 3 * 2 * 2;
    let lastLoudness = 0;
    const cylRadius = 100;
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
        '    gl_FragColor = vec4( col.r, col.g, col.b, 1.0 );',
        '}'
    ].join('\n');

    function scaleGroupVectorLength(groupC, groupI, length) {
        const v3 = new THREE.Vector3(
            group.children[groupC].geometry.attributes.position.array[groupI + 0],
            group.children[groupC].geometry.attributes.position.array[groupI + 1],
            group.children[groupC].geometry.attributes.position.array[groupI + 2]
        );
        const scalar = (length + cylRadius) / v3.distanceTo(new THREE.Vector3(0, 0, 0));

        group.children[groupC].geometry.attributes.position.array[groupI + 0] *= scalar;
        group.children[groupC].geometry.attributes.position.array[groupI + 1] *= scalar;
        group.children[groupC].geometry.attributes.position.array[groupI + 2] *= scalar;
    }

    function setUniformColor(groupI, loudness) {
        const h = modn(250 - (loudness * 7), 360);
        group.children[groupI].material.uniforms.col.value = new THREE.Color('hsl(' + h + ', 100%, 50%)');
        view.renderer.setClearColor(new THREE.Color('hsl(' + ((h + 180) % 360) + ', 100%, 97%)'), 1);
    }

    return {
        name: 'Siphon',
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

            view.usePerspectiveCamera();
            view.camera.position.y = 0;
            view.camera.position.z = 0;

            view.renderer.autoClearColor = true;
            view.renderer.setClearColor(new THREE.Color('hsl(0, 0%, 100%)'), 1);

            let posX = 0;

            for (let i = 0; i < numBands; i++) {
                const geometry = new THREE.CylinderGeometry(cylRadius, cylRadius, barLen, (numBars * 2) - 1, 1, true);
                const uniforms = {
                    col: { value: new THREE.Color('hsl(240, 100%, 50%)') }
                };
                const material = new THREE.ShaderMaterial({
                    uniforms,
                    vertexShader,
                    fragmentShader,
                    side: THREE.BackSide
                });
                const cylinder = new THREE.Mesh(geometry, material);
                cylinder.rotation.z = Math.PI / 2;
                cylinder.rotation.y = Math.PI / 2;
                cylinder.position.z = posX;
                posX -= barGap;
                group.add(cylinder);
            }
            group.rotation.z = -Math.PI / 2;
            scene.add(group);
        },
        destroy() {
            scene.remove(group);
            view.renderer.autoClearColor = false;
        },
        render() {
            analyser.getByteFrequencyData(dataArray);
            visualArray = getVisualBins(dataArray, numBars, 4, 1300);
            let loudness = getLoudness(dataArray);
            loudness = (loudness + lastLoudness) / 2;
            if (group) {
                group.scale.x = 1 - Math.min(loudness / 255, 0.80);
                group.scale.y = 1 - Math.min(loudness / 255, 0.80);

                for (let c = 0; c < group.children.length; c++) {
                    group.children[c].position.z += (loudness <= 1) ? 0 : (Math.pow((loudness / 8192) + 1, 2) - 1) * loudness * 4;
                    if (group.children[c].position.z > 10) {
                        group.children[c].position.z -= numBands * barGap;
                        currentBand = c;
                    }
                }
                for (let i = 0; i < visualArray.length; i++) {
                    scaleGroupVectorLength(currentBand, i * 3 + (numBars * 6), -visualArray[i] / 3.5 - (loudness / 7));
                    scaleGroupVectorLength(currentBand, (v / 2 - 3) - ((numBars * 3) + (i * 3)) + (numBars * 3) + (numBars * 6), -visualArray[i] / 3.5 - (loudness / 7));
                    group.children[currentBand].geometry.attributes.position.needsUpdate = true;
                }
                setUniformColor(currentBand, loudness);
            }
            lastLoudness = loudness;
        }
    };
}
