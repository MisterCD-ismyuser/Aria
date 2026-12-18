import { S } from './state.js';
import { drawWaveformForLine } from './init.js';
import { pushHistory } from './state.js';
import { fmt } from './src/playback-shim.js';
import { getState as getPlayerState } from './src/player-store.js';
import { seek, play } from './src/player/service.ts';
import * as config from './config.js';

export function posWord(el, w, line) {
  const ld = Math.max(1, line.endMs - line.startMs);
  const leftPercent = Math.max(0, (w.startMs - line.startMs) / ld * 100);
  const widthPercent = Math.max(1, Math.min(100 - leftPercent, (w.endMs - w.startMs) / ld * 100));
  
  el.style.left = leftPercent + '%';
  el.style.width = widthPercent + '%';
  
  const d = el.querySelector('.word-duration');
  if(d) d.textContent = ((w.endMs - w.startMs) / 1000).toFixed(3) + 's';
}

// ── Drag Logic ──
export function bindDrag(el, word, line, tc, isPl = false) {
  const lh=el.querySelector('.resize-handle.left'), rh=el.querySelector('.resize-handle.right');
  let mode=null, sx=0, snap={}, hasDragged=false;
  const MIN=20; // 20ms min

  function getSiblings() {
    if (isPl) return [];
    const isBg = word.role === 'x-bg';
    return line.words.filter(w => !w.isPl && (w.role === 'x-bg') === isBg).sort((a, b) => a.startMs - b.startMs);
  }
  function getIdx(siblings){return siblings.findIndex(w=>w.id===word.id);}
  function capture(){
    if (isPl) {
      snap = { i: -1, s: line.startMs, e: line.endMs, lineStartMs: line.startMs, lineEndMs: line.endMs };
      return;
    }
    const siblings = getSiblings();
    const i=getIdx(siblings);
    snap={i, s:word.startMs, e:word.endMs,
      lineStartMs: line.startMs, lineEndMs: line.endMs,
      ps:i>0?siblings[i-1].startMs:null, pe:i>0?siblings[i-1].endMs:null,
      ns:i<siblings.length-1?siblings[i+1].startMs:null, ne:i<siblings.length-1?siblings[i+1].endMs:null};
  }

  function startGesture(e, m) {
    mode=m; sx=e.clientX; hasDragged=false; capture();
    snap.lineIdx = S.lines.findIndex(l => l.id === line.id);
    try { el.setPointerCapture(e.pointerId); } catch(_err) {}
    const tr=el.closest('.timeline-track'); if(tr)tr.classList.add('is-dragging');
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
  }

  lh.onpointerdown=e=>{if(e.button!==0)return;e.stopPropagation();startGesture(e,'rl');};
  rh.onpointerdown=e=>{if(e.button!==0)return;e.stopPropagation();startGesture(e,'rr');};
  el.onpointerdown=e=>{if(e.button!==0)return;if(e.target.classList.contains('resize-handle'))return;el.classList.add('dragging');startGesture(e,'drag');};

  let wfRafPending = false;
  function scheduleWaveformRedraw() {
      if (wfRafPending) return;
    wfRafPending = true;
    requestAnimationFrame(() => {
      wfRafPending = false;
      const tr = document.getElementById(`tc-${line.id}`);
      if (tr) tr.querySelectorAll('.track-content').forEach(tc => drawWaveformForLine(tc, line));
    });
  }

  // Sticky line-boundary edges: while a dragged edge's target is within the
  // configured window past the adjacent line's boundary, it locks onto the
  // boundary so overlapping is obvious. Past the window it releases.
  function snapDt(dtValue) {
    const stickMs = Math.max(0, parseInt(config.get('sticky_edge_ms', 100), 10) || 0);
    if (!stickMs) return dtValue;
    const nextLineStart = (snap.lineIdx >= 0 && snap.lineIdx < S.lines.length - 1) ? S.lines[snap.lineIdx + 1].startMs : null;
    const prevLineEnd = snap.lineIdx > 0 ? S.lines[snap.lineIdx - 1].endMs : null;
    if (mode === 'rr') {
      const targetEnd = snap.e + dtValue;
      if (nextLineStart !== null && targetEnd > nextLineStart && targetEnd < nextLineStart + stickMs) {
        return nextLineStart - snap.e;
      }
    } else if (mode === 'rl') {
      const targetStart = snap.s + dtValue;
      if (prevLineEnd !== null && targetStart < prevLineEnd && targetStart > prevLineEnd - stickMs) {
        return prevLineEnd - snap.s;
      }
    } else if (mode === 'drag') {
      if (dtValue >= 0) {
        const targetEnd = snap.e + dtValue;
        if (nextLineStart !== null && targetEnd > nextLineStart && targetEnd < nextLineStart + stickMs) {
          return nextLineStart - snap.e;
        }
      } else {
        const targetStart = snap.s + dtValue;
        if (prevLineEnd !== null && targetStart < prevLineEnd && targetStart > prevLineEnd - stickMs) {
          return prevLineEnd - snap.s;
        }
      }
    }
    return dtValue;
  }

  function onMove(e){
    if(!mode)return;
    if(Math.abs(e.clientX - sx) > 2) hasDragged = true;
    const tw=tc.getBoundingClientRect().width;
    if(!tw)return;
    const ld=snap.lineEndMs-snap.lineStartMs;
    let dt=Math.round((e.clientX-sx)/tw*ld);

    const siblings = getSiblings();
    const i=getIdx(siblings);
    const prev=i>0?siblings[i-1]:null;
    const next=i<siblings.length-1?siblings[i+1]:null;

    const isPrevAdjacent = prev && Math.abs(snap.s - snap.pe) <= 1;
    const isNextAdjacent = next && Math.abs(snap.ns - snap.e) <= 1;

    if(mode==='drag'){
      let mxL = prev ? (isPrevAdjacent ? -((snap.pe - snap.ps) - MIN) : -((snap.s - snap.pe) - MIN)) : -(snap.s - 0);
      let mxR = next ? (isNextAdjacent ? (snap.ne - snap.ns) - MIN : (snap.ns - snap.e) - MIN) : (getPlayerState().track?.durationMs || 0) - snap.e;
      dt=Math.max(mxL,Math.min(mxR,dt));
      dt=snapDt(dt);
      word.startMs=snap.s+dt; word.endMs=snap.e+dt;
      if(prev && isPrevAdjacent){prev.endMs=snap.pe+dt;}
      if(next && isNextAdjacent){next.startMs=snap.ns+dt;}
    } else if(mode==='rr'){
      let mxL = -((snap.e - snap.s) - MIN);
      let mxR = next ? (isNextAdjacent ? (snap.ne - snap.ns) - MIN : (snap.ns - snap.e) - MIN) : (getPlayerState().track?.durationMs || 0) - snap.e;
      dt=Math.max(mxL,Math.min(mxR,dt));
      dt=snapDt(dt);
      word.endMs=snap.e+dt;
      if(next && isNextAdjacent){next.startMs=snap.ns+dt;}
    } else if(mode==='rl'){
      let mxL = prev ? (isPrevAdjacent ? -((snap.pe - snap.ps) - MIN) : -((snap.s - snap.pe) - MIN)) : -(snap.s - 0);
      let mxR = (snap.e - snap.s) - MIN;
      dt=Math.max(mxL,Math.min(mxR,dt));
      dt=snapDt(dt);
      word.startMs=snap.s+dt;
      if(prev && isPrevAdjacent){prev.endMs=snap.pe+dt;}
    }

    if(!isPl) {
      const allStarts = line.words.map(w => w.startMs);
      const allEnds = line.words.map(w => w.endMs);
      if (allStarts.length > 0) line.startMs = Math.min(...allStarts);
      if (allEnds.length > 0) line.endMs = Math.max(...allEnds);
      line.words.forEach(w => posWord(document.getElementById(`w-${w.id}`), w, line));
    } else {
      line.startMs = word.startMs;
      line.endMs = word.endMs;
      posWord(el, word, line);
    }

    // rAF-throttled waveform redraw
    if (S.audioBuffer && (!prev || !next)) {
        scheduleWaveformRedraw();
    }

    const tr = document.getElementById(`tc-${line.id}`);
    if (tr) {
      const infoEl = tr.querySelector('.track-info');
      if (infoEl) infoEl.innerHTML = fmt(line.startMs/1000);
      const endEl = tr.querySelector('.track-end-time');
      if (endEl) endEl.innerHTML = fmt(line.endMs/1000);
    }
  }

  function onUp(){
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    if(mode){
      el.classList.remove('dragging');
      const tr = el.closest('.timeline-track');
      if (tr) tr.classList.remove('is-dragging');
      if(hasDragged){
        pushHistory();
        S.dragJustFinished = true;
        setTimeout(() => S.dragJustFinished = false, 100);
      }
      // Don't force a seek+play when the song already ended during the drag -
      // resuming an ended track wedges the player (silent mpv, frozen lyrics,
      // visualizer animating from its never-stopped hidden element).
      const st = getPlayerState();
      const dur = st.track?.durationMs || 0;
      const songEnded = !st.isPlaying && st.isPaused && dur > 0 && st.positionMs >= dur - 500;
      if (!songEnded) {
        seek(word.startMs);
        if (!st.isPlaying) play();
      }
      mode=null;
    }
  }
}
