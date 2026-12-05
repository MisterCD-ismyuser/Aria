
import { $, saveFileToDB } from './db.js';
import { S, pushHistory, markClean } from './state.js';
import { showLRCLibModal } from './import-export.js';
import { DEMUCS_MODEL_URL, DEMUCS_CHUNK, DEMUCS_SR } from './auto-time.js';
import * as playerService from './src/player/service.ts';
import { decodeAudioForWaveform, loadLyricsFromPath } from './init.js';
import * as bridge from './bridge.js';

export function resampleAudio(origData, origRate, targetRate) {
    if (origRate === targetRate) return origData;
    const ratio = targetRate / origRate;
    const newLen = Math.round(origData.length * ratio);
    const out = new Float32Array(newLen);
    for (let i = 0; i < newLen; i++) {
        const srcIdx = i / ratio;
        const lo = Math.floor(srcIdx);
        const hi = Math.min(lo + 1, origData.length - 1);
        const frac = srcIdx - lo;
        out[i] = origData[lo] * (1 - frac) + origData[hi] * frac;
    }
    return out;
}

export async function separateVocals(audioBuffer, progressCb) {
    console.log('[Demucs] Starting vocal separation...');
    const t0 = performance.now();
    progressCb && progressCb('Loading ONNX Runtime...');
    const ort = await import('https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.1/dist/ort.min.mjs');
    console.log('[Demucs] ORT loaded in', Math.round(performance.now() - t0), 'ms');

    if (!S.demucsSession) {
        progressCb && progressCb('Loading vocal separation model (~173MB)...');
        const t1 = performance.now();
        const eps = ['webgpu', 'wasm'];
        console.log('[Demucs] Trying execution providers:', eps);
        try {
            S.demucsSession = await ort.InferenceSession.create(DEMUCS_MODEL_URL, {
                executionProviders: eps,
                graphOptimizationLevel: 'all'
            });
        } catch (e) {
            console.warn('[Demucs] WebGPU not available, using WASM (CPU) fallback:', e.message);
            S.demucsSession = await ort.InferenceSession.create(DEMUCS_MODEL_URL, {
                executionProviders: ['wasm'],
                graphOptimizationLevel: 'all'
            });
        }
        console.log('[Demucs] Session created in', Math.round(performance.now() - t1), 'ms');
        console.log('[Demucs] Inputs:', S.demucsSession.inputNames, 'Outputs:', S.demucsSession.outputNames);
    }

    const origRate = audioBuffer.sampleRate;
    const origData = audioBuffer.getChannelData(0);
    const stereo = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : origData;
    const resampledL = resampleAudio(origData, origRate, DEMUCS_SR);
    const resampledR = resampleAudio(stereo, origRate, DEMUCS_SR);
    const totalSamples = resampledL.length;
    const chunkSize = DEMUCS_CHUNK;
    const numChunks = Math.ceil(totalSamples / chunkSize);
    const paddedLen = numChunks * chunkSize;
    const padL = new Float32Array(paddedLen);
    const padR = new Float32Array(paddedLen);
    padL.set(resampledL);
    padR.set(resampledR);
    const vocalsOut = new Float32Array(paddedLen);
    const latentData = new Float32Array(1 * 4 * 2048 * 336);
    const durationSec = (totalSamples / DEMUCS_SR).toFixed(1);
    console.log('[Demucs] Audio:', durationSec + 's,', numChunks, 'chunks of', chunkSize, 'samples');
    const chunkTimes = [];
    for (let c = 0; c < numChunks; c++) {
        const chunkStartTime = performance.now();
        const offset = c * chunkSize;
        const eta = c > 0 ? ((chunkStartTime - t0) / c * (numChunks - c) / 1000).toFixed(0) : '?';
        progressCb && progressCb('Separating vocals: chunk ' + (c + 1) + '/' + numChunks + ' (~' + eta + 's remaining)');
        const inputData = new Float32Array(2 * chunkSize);
        for (let i = 0; i < chunkSize; i++) {
            inputData[i] = padL[offset + i];
            inputData[chunkSize + i] = padR[offset + i];
        }
        const inputTensor = new ort.Tensor('float32', inputData, [1, 2, chunkSize]);
        const latentTensor = new ort.Tensor('float32', latentData.slice(), [1, 4, 2048, 336]);
        const results = await S.demucsSession.run({ input: inputTensor, x: latentTensor });
        const output = results.add_67.data;
        const vocalsOffset = 3 * 2 * chunkSize;
        for (let i = 0; i < chunkSize; i++) {
            vocalsOut[offset + i] = (output[vocalsOffset + i] + output[vocalsOffset + chunkSize + i]) / 2;
        }
        const chunkMs = Math.round(performance.now() - chunkStartTime);
        chunkTimes.push(chunkMs);
        console.log('[Demucs] Chunk ' + (c + 1) + '/' + numChunks + ': ' + chunkMs + 'ms');
    }
    const totalSec = ((performance.now() - t0) / 1000).toFixed(1);
    const avgChunk = Math.round(chunkTimes.reduce((a, b) => a + b, 0) / chunkTimes.length);
    console.log('[Demucs] Done! Total: ' + totalSec + 's, avg chunk: ' + avgChunk + 'ms');
    return { audio: vocalsOut.length > totalSamples ? vocalsOut.subarray(0, totalSamples) : vocalsOut, sampleRate: DEMUCS_SR };
}

export function handleAudioFile(f, isRestore = false) {
  if(f){
    // Get native file path for mpv bridge
    const filePath = f.path || window._nativeAudioPath || '';
    window._nativeAudioPath = filePath;
    S.lastAudioFile = f;
    if (!isRestore) saveFileToDB('lastAudio', f);
    playerService.stop();

    if (!isRestore) {
        S.audioFilename = f.name.replace(/\.[^/.]+$/, "");
        S.originalFilename = S.audioFilename;
        S.audioFullname = f.name;
    } else if (!S.audioFilename) {
        S.audioFilename = f.name.replace(/\.[^/.]+$/, "");
        S.originalFilename = S.audioFilename;
        S.audioFullname = f.name;
    }

    // Load into the player service for playback. On the editor page this
    // registers the file as the editor's track so end-of-track rewinds
    // instead of advancing the queue.
    if (filePath) {
        const onEditor = (window.location.hash || '').startsWith('#/editor');
        playerService.loadTrack(filePath, true, onEditor);
    }

    S.waveformCache.clear();
    S.audioBuffer = null;

    // Read file bytes for waveform decoding (independent of mpv playback)
    const reader = new FileReader();
    reader.onload = (event) => {
      const arrayBuffer = event.target.result;
      try { decodeAudioForWaveform(arrayBuffer); } catch(e) { console.warn('[Waveform] decode failed:', e); }

      // Auto-detect matching lyrics file
      console.log('[Auto-detect] nativePath=' + filePath + ' lines=' + S.lines.length + ' lyricsFN=' + S.lyricsFilename);
      if (!isRestore && (!S.lines.length || !S.lyricsFilename)) {
          function _tryAutoDetect(p) {
              if (!p) return;
              console.log('[Auto-detect] calling bridge with path:', p);
              bridge.findLyricsForAudio(p, function(lyricsPath) {
                  console.log('[Auto-detect] bridge returned:', lyricsPath);
                  if (!lyricsPath) return;
                  var fname = lyricsPath.split('/').pop().split('\\').pop();
                  var toast = $('lyrics-autodetect-toast');
                  var msg = $('lyrics-autodetect-msg');
                  if (toast && msg) {
                      msg.textContent = 'Lyrics auto-detected: ' + fname + '. Load a different file or click to dismiss.';
                      toast.style.display = 'flex';
                      setTimeout(function() { toast.style.display = 'none'; }, 6000);
                  }
                  loadLyricsFromPath(lyricsPath);
              });
          }
          if (filePath) {
              _tryAutoDetect(filePath);
          } else if (bridge.isReady()) {
              bridge.getAudioPath(function(p) { _tryAutoDetect(p); });
          }
      }
    };
    reader.onerror = () => console.error("Error reading audio file");
    reader.readAsArrayBuffer(f);

    if (!isRestore) {
      pushHistory();
      // Loading audio establishes the clean baseline - only edits after this
      // point (and undo past it) count as unsaved.
      markClean();
    }
  }
}

const inputAudio = $('input-audio');
if (inputAudio) {
  inputAudio.onchange = e => {
    handleAudioFile(e.target.files[0]);
    e.target.value = "";
  };
}

if ($('btn-load-audio')) $('btn-load-audio').onclick = () => { if ($('input-audio')) $('input-audio').click(); };
if ($('btn-load-lyrics')) $('btn-load-lyrics').onclick = () => showLRCLibModal();
