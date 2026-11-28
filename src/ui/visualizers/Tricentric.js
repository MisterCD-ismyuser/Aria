// Tricentric.js - Triangular visualization with rotation
// Ported from Vissonance (MIT) - jQuery removed

import * as THREE from 'three';
import { getVisualBins, arrayAverage } from './Spectrum.js';

export default function Tricentric() {
    let group;
    let analyser;
    let view;
    let scene;
    let bufferLength;
    let dataArray;
    let visualArray;
    const fsize = 4096;
    const numBars = 32;
    let spectrum;

    const vertexShader = [
        'void main() {',
        '    gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );',
        '}'
    ].join('\n');

    const fragmentShader = [
        'uniform vec3 col;',
        'uniform float alpha;',
        'void main() {',
        '    gl_FragColor = vec4( col.r, col.g, col.b, alpha );',
        '}'
    ].join('\n');

    function setUniformColor(groupI, h, s, l) {
        group.children[groupI].material.uniforms.col.value = new THREE.Color('hsl(' + h + ', ' + s + '%, ' + l + '%)');
        group.children[groupI].material.uniforms.alpha.value = s / 100;
    }

    return {
        name: 'Tricentric',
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
            view.camera.position.z = 510;
            view.camera.fov = 45;
            view.camera.updateProjectionMatrix();

            let positionZ = 498;

            for (let i = 0; i < numBars; i++) {
                const geometry = new THREE.CylinderGeometry(20, 20, 2, 3, 1, true);
                const uniforms = {
                    col: { value: new THREE.Color('hsl(250, 100%, 70%)') },
                    alpha: { value: 1 }
                };
                const material = new THREE.ShaderMaterial({
                    uniforms,
                    vertexShader,
                    fragmentShader,
                    side: THREE.DoubleSide
                });
                const cylinder = new THREE.Mesh(geometry, material);
                cylinder.position.z = positionZ;
                cylinder.rotation.x = Math.PI / 2;
                positionZ -= 3;
                group.add(cylinder);
            }
            scene.add(group);
        },
        destroy() {
            scene.remove(group);
        },
        render() {
            analyser.getByteFrequencyData(dataArray);
            visualArray = getVisualBins(dataArray, 32, 0, 1300);
            const avg = arrayAverage(visualArray);
            view.camera.rotation.z += (avg <= 1) ? 0 : Math.pow((avg / 8192) + 1, 2) - 1;
            if (group) {
                for (let i = 0; i < visualArray.length; i++) {
                    setUniformColor(i, 308 - (visualArray[i]), parseInt(avg / 255 * 40) + 60, parseInt(visualArray[i] / 255 * 25) + 45);
                    group.children[i].scale.x = ((visualArray[i] / 255) * (avg / 255)) + 0.25;
                    group.children[i].scale.y = ((visualArray[i] / 255) * (avg / 255)) + 0.25;
                    group.children[i].scale.z = ((visualArray[i] / 255) * (avg / 255)) + 0.25;
                }
            }
        }
    };
}
