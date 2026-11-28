// Iris.js - Radial visualization with color shifts
// Ported from Vissonance (MIT) - jQuery removed

import * as THREE from 'three';
import { getVisualBins, getLoudness, modn } from './Spectrum.js';

export default function Iris() {
    let group;
    let analyser;
    let view;
    let scene;
    let bufferLength;
    let dataArray;
    let visualArray;
    const fsize = 4096;
    const numBars = 128;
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
        '    gl_FragColor = vec4( -pos.z/180.0 * col.r, -pos.z/180.0 * col.g, -pos.z/180.0 * col.b, 1.0 );',
        '}'
    ].join('\n');

    function setUniformColor(groupI, loudness) {
        const h = modn(250 - (loudness * 2.2), 360);
        group.children[groupI].material.uniforms.col.value = new THREE.Color('hsl(' + h + ', 100%, 50%)');
    }

    return {
        name: 'Iris',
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
            view.camera.position.z = 250;

            for (let i = 0; i < numBars / 2; i++) {
                const uniforms = {
                    col: { value: new THREE.Color('hsl(240, 100%, 50%)') }
                };
                const material = new THREE.ShaderMaterial({
                    uniforms,
                    vertexShader,
                    fragmentShader
                });

                let geometry = new THREE.PlaneGeometry(3, 500, 1);
                geometry.rotateX(Math.PI / 1.8);
                geometry.applyMatrix4(new THREE.Matrix4().makeTranslation(0, 60, 0));
                const plane1 = new THREE.Mesh(geometry, material);
                plane1.rotation.z = i * (Math.PI * 2 / numBars) + (Math.PI / numBars);
                group.add(plane1);

                geometry = new THREE.PlaneGeometry(3, 500, 1);
                geometry.rotateX(Math.PI / 1.8);
                geometry.applyMatrix4(new THREE.Matrix4().makeTranslation(0, 60, 0));
                const plane2 = new THREE.Mesh(geometry, material);
                plane2.rotation.z = -i * (Math.PI * 2 / numBars) - (Math.PI / numBars);
                group.add(plane2);
            }
            scene.add(group);
        },
        destroy() {
            scene.remove(group);
        },
        render() {
            analyser.getByteFrequencyData(dataArray);
            const loudness = getLoudness(dataArray);
            visualArray = getVisualBins(dataArray, numBars, 4, 1300);
            if (group) {
                for (let i = 0; i < visualArray.length / 2; i++) {
                    setUniformColor(i * 2, loudness);

                    group.children[i * 2].geometry.attributes.position.array[7] = visualArray[i] / 2 + (65 + (loudness / 1.5));
                    group.children[i * 2].geometry.attributes.position.array[10] = visualArray[i] / 2 + (65 + (loudness / 1.5));
                    group.children[i * 2].geometry.attributes.position.needsUpdate = true;

                    group.children[i * 2 + 1].geometry.attributes.position.array[7] = visualArray[i] / 2 + (65 + (loudness / 1.5));
                    group.children[i * 2 + 1].geometry.attributes.position.array[10] = visualArray[i] / 2 + (65 + (loudness / 1.5));
                    group.children[i * 2 + 1].geometry.attributes.position.needsUpdate = true;
                }
            }
        }
    };
}
