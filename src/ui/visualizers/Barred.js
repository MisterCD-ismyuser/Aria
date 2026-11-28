// Barred.js - Spectrum bars visualization
// Ported from Vissonance (MIT) - jQuery removed

import * as THREE from 'three';
import { getVisualBins } from './Spectrum.js';

export default function Barred() {
    let group;
    let analyser;
    let view;
    let scene;
    let bufferLength;
    let dataArray;
    let visualArray;
    const fsize = 4096;
    const numBars = 64;
    let spectrum;

    const vertexShader = [
        'void main() {',
        '    gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );',
        '}'
    ].join('\n');

    const fragmentShader = [
        'void main() {',
        '    gl_FragColor = vec4( gl_FragCoord.y/500.0, 0, gl_FragCoord.y/1000.0, 1.0 );',
        '}'
    ].join('\n');

    return {
        name: 'Barred',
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

            view.useOrthographicCamera();

            let posX = -20 * (numBars / 2);

            for (let i = 0; i < numBars; i++) {
                const geometry = new THREE.PlaneGeometry(18, 5, 1);
                const uniforms = {};
                const material = new THREE.ShaderMaterial({
                    uniforms,
                    vertexShader,
                    fragmentShader
                });
                const plane = new THREE.Mesh(geometry, material);
                plane.position.x = posX;
                posX += 20;
                group.add(plane);
            }

            scene.add(group);
        },
        destroy() {
            scene.remove(group);
        },
        render() {
            analyser.getByteFrequencyData(dataArray);
            visualArray = getVisualBins(dataArray, numBars, 4, 1300);
            if (group) {
                for (let i = 0; i < visualArray.length; i++) {
                    group.children[i].geometry.attributes.position.array[1] = visualArray[i];
                    group.children[i].geometry.attributes.position.array[4] = visualArray[i];
                    group.children[i].geometry.attributes.position.needsUpdate = true;
                }
            }
        }
    };
}
