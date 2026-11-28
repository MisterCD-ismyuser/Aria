// ── Script.js - Thin re-export shell ──
// All logic split into focused modules. This file exists for backward
// compatibility with older import paths. New code should import from the
// concrete module (e.g. ./src/player/service.ts).

export { resampleAudio, separateVocals, handleAudioFile } from './file-loader.js';
export { posWord, bindDrag } from './drag.js';
export {
    renderTimeline, observeWaveforms,
    createAddLineBtn, insertBlankLine
} from './timeline.js';
export {
    findTapIndexNearTime, wordTapMovePointer, wordTapSetTimestamp,
    prevWord, nextWord, setupWordTapClickHandler
} from './word-tap.js';
export { getFlattenedWords, fmt } from './src/playback-shim.js';
export {
    play as togglePlay,
    stop as stopPlay,
    seek as seekMs,
    loadTrack as loadAndPlay,
    setVolume,
    setRepeat as toggleRepeat,
} from './src/player/service.ts';
