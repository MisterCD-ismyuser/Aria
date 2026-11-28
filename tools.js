// ── Tools ──
import { $ } from './db.js';
import { autoFillWords, syncBgRoles, tokenizeText, joinLyricWords } from './parser.js';
import * as config from './config.js';
import { S, pushHistory } from './state.js';
import { getState as getPlayerState } from './src/player/store.ts';

// --- Gap Filling Logic ---
export function fillGapToStart() {
  if (S.lines.length === 0) return false;
  S.lines.sort((a,b) => a.startMs - b.startMs);
  if (S.lines[0].startMs > 10) {
    const maxId = S.lines.reduce((max, l) => Math.max(max, l.id || 0), 0);
    S.lines.unshift({
      id: maxId + 1,
      startMs: 0,
      endMs: S.lines[0].startMs,
      text: "",
      words: []
    });
    return true;
  }
  return false;
}

export function fillGapsBetweenLines() {
  if(S.lines.length < 1) return false;
  S.lines.sort((a,b)=>a.startMs-b.startMs);
  let changed = false;
  const newLines = [];
  let maxId = S.lines.reduce((max, l) => Math.max(max, l.id || 0), 0);
  for(let i=0; i<S.lines.length; i++){
    newLines.push(S.lines[i]);
    if(i < S.lines.length - 1){
      const currentEnd = S.lines[i].endMs;
      const nextStart = S.lines[i+1].startMs;
      if(nextStart - currentEnd > 10){
        maxId++;
        newLines.push({
          id: maxId,
          startMs: currentEnd,
          endMs: nextStart,
          text: "",
          words: []
        });
        changed = true;
      }
    }
  }
  if (changed) S.lines = newLines;
  return changed;
}

export function fillGapToEnd() {
  const dur = getPlayerState().track?.durationMs ?? 0;
  if (!dur || dur <= 0) return false;
  S.lines.sort((a,b) => a.startMs - b.startMs);
  const lastLine = S.lines.length > 0 ? S.lines[S.lines.length - 1] : null;
  const lastEnd = lastLine ? lastLine.endMs : 0;
  if(dur - lastEnd > 10){
    const maxId = S.lines.reduce((max, l) => Math.max(max, l.id || 0), 0);
    S.lines.push({
      id: maxId + 1,
      startMs: lastEnd,
      endMs: dur,
      text: "",
      words: []
    });
    return true;
  }
  return false;
}


export async function mergeSelectedLines() {
  const checks = Array.from(document.querySelectorAll('.line-checkbox:checked')).map(c => Number(c.dataset.id));
  if (checks.length > 1) {
    const selected = S.lines.filter(l => checks.includes(l.id));
    const first = selected[0], last = selected[selected.length - 1];
    first.endMs = last.endMs;
    first.text = selected.map(l => (l.text || "").trim()).filter(t => t).join(' ');

    // Collect words from all selected lines
    // Empty lines (no words, no text) become blank word blocks using line timestamps
    const allWords = [];
    selected.forEach(l => {
      if (l.words && l.words.length > 0) {
        l.words.forEach(w => {
          const newWord = { ...w };
          if (allWords.length > 0) {
            const prevWord = allWords[allWords.length - 1];
            if (prevWord.endMs < newWord.startMs) {
              prevWord.endMs = newWord.startMs;
            }
          }
          allWords.push(newWord);
        });
      } else {
        // Preserve empty lines as blank words during merge
        if (allWords.length > 0) {
          const prevWord = allWords[allWords.length - 1];
          if (prevWord.endMs < l.startMs) prevWord.endMs = l.startMs;
        }
        allWords.push({ id: Math.floor(Math.random() * 1000000), text: "", startMs: l.startMs, endMs: l.endMs });
      }
    });
    first.words = allWords;
    // Ensure the merged line's words cover the full duration without gaps
    autoFillWords([first]);
    // If the merged result is purely blank, revert to empty line placeholder
    const { normalizeLines } = await import('./init.js');
    normalizeLines([first]);

    S.lines = S.lines.filter(l => l.id === first.id || !checks.includes(l.id));
    pushHistory();
    const { renderTimeline } = await import('./script.js');
    renderTimeline();
  } else {
    showToast("Please select at least two lines to merge.");
  }
}

function showToast(msg) {
    const el = document.createElement('div');
    el.textContent = msg;
    el.className = 'aria-toast';
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2500);
}


export async function resolveTimingOverlaps() {
    clampWordOverlaps(S.lines);
    clampCrossLineOverlaps(S.lines);
    clampWordOverlaps(S.lines);
    pushHistory();
    const { renderTimeline } = await import('./script.js');
    renderTimeline();
}

// Push same-role words on separate lines apart so main/main and bg/bg never
// overlap across lines, while leaving bg↔main layering (within or across
// lines) untouched. Each role's words are processed in time order with a
// running end, so a bg word only ever gets pushed by earlier bg words, never
// by main words (and vice versa).
export function clampCrossLineOverlaps(lines) {
    const minD = 20;
    const mainWords = [];
    const bgWords = [];
    lines.forEach(line => {
        if (!line.words || !line.words.length) return;
        line.words.forEach(w => {
            if (w.isPl) return;
            if (w.role === 'x-bg') bgWords.push(w);
            else mainWords.push(w);
        });
    });
    const clampRun = (words) => {
        const sorted = words.slice().sort((a, b) => a.startMs - b.startMs);
        let prevEnd = -Infinity;
        sorted.forEach(w => {
            if (typeof w.startMs !== 'number') w.startMs = 0;
            if (typeof w.endMs !== 'number') w.endMs = w.startMs + minD;
            if (w.endMs < w.startMs) w.endMs = w.startMs + minD;
            if (w.startMs < prevEnd) {
                w.startMs = prevEnd;
                if (w.endMs <= w.startMs) w.endMs = w.startMs + minD;
            }
            prevEnd = w.endMs;
        });
    };
    clampRun(mainWords);
    clampRun(bgWords);
}

// Clamp same-role word overlaps within each line (pure mutation). ASR/auto-time
// output can leave consecutive words overlapping slightly; this pushes each
// word's start to the previous word's end (min duration 20ms). Background vs
// main words within a line, and anything on separate lines, are left alone.
export function clampWordOverlaps(lines) {
    const minD = 20;
    lines.forEach(line => {
        if (!line.words || line.words.length < 2) return;
        const mainGroup = [];
        const bgGroup = [];
        line.words.forEach(w => {
            if (w.isPl) return;
            if (w.role === 'x-bg') bgGroup.push(w);
            else mainGroup.push(w);
        });
        [mainGroup, bgGroup].forEach(group => {
            const sorted = group.slice().sort((a, b) => a.startMs - b.startMs);
            let prevEnd = -Infinity;
            sorted.forEach(w => {
                if (typeof w.startMs !== 'number') w.startMs = line.startMs;
                if (typeof w.endMs !== 'number') w.endMs = w.startMs + minD;
                if (w.endMs < w.startMs) w.endMs = w.startMs + minD;
                if (w.startMs < prevEnd) {
                    w.startMs = prevEnd;
                    if (w.endMs <= w.startMs) w.endMs = w.startMs + minD;
                }
                prevEnd = w.endMs;
            });
        });
    });
}

// Repair non-monotonic / displaced word timestamps in final editor lines.
//
// Runs on Auto-Time output only (never on manually loaded lyrics). Per line:
//   1. LIS of word startMs (strictly increasing) = trusted anchors that keep
//      their times; equal timestamps keep the earliest word.
//   2. Non-anchor words are re-timed by interpolating each run evenly into the
//      gap between its neighboring anchors (capped so a long gap doesn't
//      spread them).
//   3. Forward clamp in spoken order enforces monotonicity + min duration, and
//      line start/end are re-derived from the repaired words.
export function sanitizeLines(lines) {
    const MIN_DUR = 50, MAX_SPAN_BASE = 600, MAX_SPAN_PER_WORD = 150;
    lines.forEach(line => {
        const words = line.words;
        if (!words || words.length < 2) return;
        const n = words.length;

        // normalize missing times
        for (const w of words) {
            if (typeof w.startMs !== 'number') w.startMs = 0;
            if (typeof w.endMs !== 'number') w.endMs = w.startMs + MIN_DUR;
        }

        // LIS of startMs (strictly increasing; equal keeps earliest)
        const starts = words.map(w => w.startMs);
        const tails = [], tailsIdx = [], prev = new Array(n).fill(-1);
        for (let i = 0; i < n; i++) {
            let lo = 0, hi = tails.length;
            while (lo < hi) { const m = (lo + hi) >> 1; if (tails[m] < starts[i]) lo = m + 1; else hi = m; }
            if (lo === tails.length) { tails.push(starts[i]); tailsIdx.push(i); }
            else if (starts[i] < tails[lo]) { tails[lo] = starts[i]; tailsIdx[lo] = i; }
            else continue;
            prev[i] = lo > 0 ? tailsIdx[lo - 1] : -1;
        }
        const anchor = new Set();
        let k = tailsIdx.length ? tailsIdx[tailsIdx.length - 1] : -1;
        while (k !== -1) { anchor.add(k); k = prev[k]; }
        if (!anchor.size) return;

        const anchors = [];
        for (let i = 0; i < n; i++) if (anchor.has(i)) anchors.push(i);

        function placeRun(indices, spaceStart, spaceEnd) {
            if (!indices.length) return;
            let span = spaceEnd - spaceStart;
            if (span < MIN_DUR * indices.length) span = MIN_DUR * indices.length;
            const cap = MAX_SPAN_BASE + MAX_SPAN_PER_WORD * indices.length;
            if (span > cap) span = cap;
            const step = span / indices.length;
            indices.forEach((wi, j) => {
                const s = Math.round(spaceStart + step * j);
                const e = Math.round(s + step);
                words[wi].startMs = Math.min(s, spaceEnd);
                words[wi].endMs = Math.min(Math.max(e, words[wi].startMs + MIN_DUR), spaceEnd);
            });
        }

        // re-time runs between anchors using anchor STARTS (ends are jumbled too)
        let run = [], ai = 0;
        for (let i = 0; i < n; i++) {
            if (anchor.has(i)) {
                if (run.length) {
                    const prevAnchorStart = ai > 0 ? words[anchors[ai - 1]].startMs : null;
                    const spaceStart = prevAnchorStart != null ? prevAnchorStart + MIN_DUR : Math.max(0, words[i].startMs - (run.length * 150 + 500));
                    placeRun(run, spaceStart, words[i].startMs);
                    run = [];
                }
                ai++;
            } else {
                run.push(i);
            }
        }
        if (run.length) {
            const lastAnchor = anchors[anchors.length - 1];
            const start = words[lastAnchor].startMs + MIN_DUR;
            placeRun(run, start, start + MAX_SPAN_BASE + MAX_SPAN_PER_WORD * run.length);
        }

        // forward clamp in spoken order (monotonic + min duration + no overlap)
        let prevEnd = 0;
        for (let i = 0; i < n; i++) {
            const w = words[i];
            if (w.startMs < prevEnd) w.startMs = prevEnd;
            if (w.endMs < w.startMs + MIN_DUR) w.endMs = w.startMs + MIN_DUR;
            if (i + 1 < n && w.endMs > words[i + 1].startMs) {
                w.endMs = Math.max(w.startMs + MIN_DUR, words[i + 1].startMs);
            }
            prevEnd = w.endMs;
        }

        // re-derive line boundaries from the repaired words
        if (words.length) {
            line.startMs = words[0].startMs;
            line.endMs = words[words.length - 1].endMs;
        }
    });
}

export async function sequentializeOverlaps() {
    let changed = false;
    for (let i = 0; i < S.lines.length - 1; i++) {
        if (S.lines[i].endMs > S.lines[i + 1].startMs) {
            const diff = S.lines[i].endMs - S.lines[i + 1].startMs;
            for (let k = i + 1; k < S.lines.length; k++) {
                S.lines[k].startMs += diff;
                S.lines[k].endMs += diff;
                if (S.lines[k].words) {
                    S.lines[k].words.forEach(w => {
                        w.startMs += diff;
                        w.endMs += diff;
                    });
                }
            }
            changed = true;
        }
    }
    if (changed) {
        pushHistory();
        const { renderTimeline } = await import('./script.js');
        renderTimeline();
    }
}
$('btn-merge-header').onclick = mergeSelectedLines;
$('btn-fix-overlaps').onclick = resolveTimingOverlaps;

export function checkOverlaps() {
    const overlaps = [];
    // Same-role words (main or background) may not overlap - whether within a
    // single line or across separate lines. Background↔main overlap (anywhere)
    // is allowed and handled separately by the format warning.
    const allWords = [];
    for (let i = 0; i < S.lines.length; i++) {
        const line = S.lines[i];
        if (!line.words) continue;
        const mainGroup = [];
        const bgGroup = [];
        line.words.forEach(w => {
            if (w.isPl) return;
            if (w.role === 'x-bg') bgGroup.push(w);
            else mainGroup.push(w);
        });
        mainGroup.forEach(w => allWords.push({ line: i + 1, role: 'main', word: w }));
        bgGroup.forEach(w => allWords.push({ line: i + 1, role: 'background', word: w }));
        if (mainGroup.length + bgGroup.length < 2) continue;
        const checkGroup = (group, role) => {
            const sorted = group.slice().sort((a, b) => a.startMs - b.startMs);
            for (let k = 0; k < sorted.length - 1; k++) {
                if (sorted[k].endMs > sorted[k + 1].startMs) {
                    overlaps.push({ line: i + 1, role, words: [sorted[k], sorted[k + 1]] });
                }
            }
        };
        checkGroup(mainGroup, 'main');
        checkGroup(bgGroup, 'background');
    }

    // Cross-line same-role overlaps: allowed, but still flagged so the user
    // knows. Sorted by start, any later same-role word on a different line that
    // starts before the earlier word's end is a cross-line overlap.
    const byRole = { main: [], background: [] };
    allWords.forEach(e => byRole[e.role].push(e));
    Object.keys(byRole).forEach(role => {
        const list = byRole[role].slice().sort((a, b) => a.word.startMs - b.word.startMs);
        for (let k = 0; k < list.length - 1; k++) {
            for (let j = k + 1; j < list.length; j++) {
                if (list[j].word.startMs >= list[k].word.endMs) break;
                if (list[j].line !== list[k].line) {
                    overlaps.push({ line1: list[k].line, line2: list[j].line, role, words: [list[k].word, list[j].word] });
                }
            }
        }
    });
    return overlaps;
}

export function showOverlapWarning(overlaps, onProceed) {
    const msg = overlaps.map(o => {
        if (o.line1) {
            const roleLabel = o.role === 'background' ? 'background' : 'main';
            const a = (o.words && o.words[0] && o.words[0].text) || '?';
            const b = (o.words && o.words[1] && o.words[1].text) || '?';
            return `Line <strong>${o.line1}</strong> and Line <strong>${o.line2}</strong>: overlapping <strong>${roleLabel}</strong> words “${a.trim()}” and “${b.trim()}”`;
        }
        if (o.role) {
            const roleLabel = o.role === 'background' ? 'background' : 'main';
            const a = (o.words && o.words[0] && o.words[0].text) || '?';
            const b = (o.words && o.words[1] && o.words[1].text) || '?';
            return `Line <strong>${o.line}</strong>: overlapping <strong>${roleLabel}</strong> words “${a.trim()}” and “${b.trim()}”`;
        }
        return `Line <strong>${o.line1}</strong> and Line <strong>${o.line2}</strong>`;
    }).join('<br>');

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.style.cssText = 'position:fixed; inset:0; z-index:100000; display:flex; align-items:center; justify-content:center; background:rgba(0,0,0,0.5);';

    const box = document.createElement('div');
    box.className = 'modal-box';
    box.style.cssText = 'width:440px; background:var(--bg-panel); border:1px solid var(--border); border-radius:12px; display:flex; flex-direction:column; gap:16px; padding:24px; position:relative;';

    box.innerHTML = `
        <div style="display:flex; align-items:center; justify-content:space-between;">
            <h3 style="margin:0; font-size:calc(18px + var(--font-offset)); font-weight:600; color:var(--text-main);">Overlapping Times</h3>
            <button class="modal-close" style="background:none; border:none; color:var(--text-muted); cursor:pointer; font-size:calc(22px + var(--font-offset)); padding:0; line-height:1;">&times;</button>
        </div>
        <div style="color:var(--text-muted); font-size:calc(13px + var(--font-offset));">
            ${msg}
        </div>
        <div style="color:var(--text-muted); font-size:calc(12px + var(--font-offset)); line-height:1.5;">
            Two words of the same type (main or background) can't overlap - whether within one line or across separate lines. Background vocals may overlap main vocals. This may cause issues when saving or exporting your lyrics.
        </div>
        <div style="display:flex; flex-wrap:wrap; gap:8px; justify-content:flex-end; margin-top:4px;">
            <button class="overlap-fix-auto" style="background:var(--accent); color:#fff; border:none; border-radius:6px; padding:8px 16px; cursor:pointer; font-size:calc(13px + var(--font-offset)); font-weight:600;">Fix Automatically</button>
            <button class="overlap-fix-manual" style="background:var(--bg-panel); color:var(--text-main); border:1px solid var(--border); border-radius:6px; padding:8px 16px; cursor:pointer; font-size:calc(13px + var(--font-offset));">Fix Manually</button>
            <button class="overlap-proceed" style="background:transparent; color:var(--text-muted); border:none; border-radius:6px; padding:8px 16px; cursor:pointer; font-size:calc(13px + var(--font-offset));">Proceed Anyway</button>
        </div>
    `;

    overlay.appendChild(box);
    document.body.appendChild(overlay);

    const close = () => { overlay.remove(); };

    overlay.querySelector('.modal-close').onclick = close;
    overlay.querySelector('.overlap-fix-auto').onclick = () => {
        resolveTimingOverlaps();
        close();
        if (onProceed) onProceed();
    };
    overlay.querySelector('.overlap-fix-manual').onclick = close;
    overlay.querySelector('.overlap-proceed').onclick = () => {
        close();
        if (onProceed) onProceed();
    };

    let mousedownOutside = false;
    overlay.addEventListener('mousedown', (e) => {
        mousedownOutside = (e.target === overlay);
    });
    overlay.addEventListener('click', (e) => {
        if (mousedownOutside && e.target === overlay) close();
    });
}

export let linesToSplit = [];
export function openSplitModal() {
  const checks=Array.from(document.querySelectorAll('.line-checkbox:checked')).map(c=>Number(c.dataset.id));
  if(checks.length === 0) return showToast("Please select at least one line to split.");
  linesToSplit = S.lines.filter(l=>checks.includes(l.id));
  
  if (linesToSplit.length === 1) {
    const l = linesToSplit[0];
    const maxW = (l.words && l.words.length > 0) ? l.words.length - 1 : (l.text.trim().split(/\s+/).length - 1);
    if(maxW < 1) return showToast("Line only has 1 word. Cannot split.");
    $('split-word-container').style.opacity = '1';
    $('split-method-word').disabled = false;
    $('split-word-index').max = maxW;
    $('split-word-index').value = Math.max(1, Math.floor((maxW+1)/2));
    updateSplitPreview();
  } else {
    $('split-method-word').disabled = true;
    $('split-word-container').style.opacity = '0.5';
    document.querySelector('input[name="split-method"][value="auto"]').checked = true;
    $('split-word-index').disabled = true;
    $('split-word-preview').textContent = "Auto only for multiple lines";
  }
  $('split-line-modal').style.display='flex';
}

$('btn-split-header').onclick = openSplitModal;

$('split-cancel').onclick = () => $('split-line-modal').style.display='none';
export function updateSplitPreview() {
    if (linesToSplit.length !== 1) return;
    const idx = parseInt($('split-word-index').value);
    const l = linesToSplit[0];
    const ws = (l.words && l.words.length > 0) ? l.words.map(w=>w.text) : l.text.trim().split(/\s+/);
    if(idx > 0 && idx < ws.length) $('split-word-preview').textContent = `... ${ws[idx-1]} | ${ws[idx]} ...`;
    else $('split-word-preview').textContent = "";
}
$('split-word-index').oninput = updateSplitPreview;
document.querySelectorAll('input[name="split-method"]').forEach(r => {
    r.onchange = () => {
        if(r.value === 'word') { $('split-word-index').disabled = false; updateSplitPreview(); }
        else { $('split-word-index').disabled = true; $('split-word-preview').textContent = ""; }
    };
});

$('split-apply').onclick=async()=>{
  const method = document.querySelector('input[name="split-method"]:checked').value;
  const splitWordIdx = parseInt($('split-word-index').value);
  const newLines=[];
  let maxId = S.lines.reduce((m, l) => {
    const idNum = Number(l.id);
    return isNaN(idNum) ? m : Math.max(m, idNum);
  }, 0);
  maxId = Math.floor(maxId);
  const checks = linesToSplit.map(l=>l.id);
  
  S.lines.forEach(l=>{
    if(checks.includes(l.id)){
      let splitIdx=0;
      if (method === 'word' && linesToSplit.length === 1) splitIdx = splitWordIdx;
      else {
          if(l.words&&l.words.length>1){
              let maxGap=-1;for(let i=0;i<l.words.length-1;i++){let gap=l.words[i+1].startMs-l.words[i].endMs;if(gap>maxGap){maxGap=gap;splitIdx=i+1;}}
          }else{
              const ws=l.text.trim().split(/\s+/);if(ws.length>1)splitIdx=Math.floor(ws.length/2);
          }
      }
      if(splitIdx>0 && splitIdx < ((l.words && l.words.length > 0) ? l.words.length : l.text.trim().split(/\s+/).length)){
          let words1=(l.words && l.words.length > 0)?l.words.slice(0,splitIdx):[];
          let words2=(l.words && l.words.length > 0)?l.words.slice(splitIdx):[];
          let text1=(l.words && l.words.length > 0)?joinLyricWords(words1):l.text.trim().split(/\s+/).slice(0,splitIdx).join(' ');
          let text2=(l.words && l.words.length > 0)?joinLyricWords(words2):l.text.trim().split(/\s+/).slice(splitIdx).join(' ');
          let end1=words1.length?words1[words1.length-1].endMs:l.startMs+(l.endMs-l.startMs)/2;
          let start2=words2.length?words2[0].startMs:end1;
          const bgEnabled = config.get('bg_vocals_enabled', true);
          syncBgRoles(words1, bgEnabled);
          syncBgRoles(words2, bgEnabled);
          newLines.push({id:l.id,startMs:l.startMs,endMs:end1,text:text1,words:words1});
          maxId++;
          newLines.push({id:maxId,startMs:start2,endMs:l.endMs,text:text2,words:words2});
      }else newLines.push(l);
    }else newLines.push(l);
  });
  S.lines=newLines;
  pushHistory();
  const { renderTimeline } = await import('./script.js');
  renderTimeline();
  $('split-line-modal').style.display='none';
};

$('format-cancel').onclick=()=>$('format-text-modal').style.display='none';
export const applyFormat=async(type)=>{const checks=document.querySelectorAll('.line-checkbox:checked');const sIds=Array.from(checks).map(c=>parseInt(c.dataset.id));const tgts=sIds.length?S.lines.filter(l=>sIds.includes(l.id)):S.lines;tgts.forEach(l=>{if(type==='upper')l.text=l.text.toUpperCase();else if(type==='lower')l.text=l.text.toLowerCase();else if(type==='title')l.text=l.text.split(' ').map(w=>w?w[0].toUpperCase()+w.slice(1).toLowerCase():'').join(' ');else if(type==='sentence')l.text=l.text?l.text[0].toUpperCase()+l.text.slice(1).toLowerCase():'';if(l.words&&l.words.length===tokenizeText(l.text).length){const ws=tokenizeText(l.text);l.words.forEach((w,i)=>w.text=ws[i]);}});pushHistory();const { renderTimeline } = await import('./script.js');renderTimeline();$('format-text-modal').style.display='none';};
$('format-title-case').onclick=()=>applyFormat('title');$('format-sentence-case').onclick=()=>applyFormat('sentence');$('format-uppercase').onclick=()=>applyFormat('upper');$('format-lowercase').onclick=()=>applyFormat('lower');

export function mergeEmptyWordsInLine(l) {
  if(!l.words || !l.words.length) return;
  
  // 1. Initial cleanup: remove truly invalid blocks (zero duration or zero timestamps)
  l.words = l.words.filter(w => {
      const t = (w.text || "").trim();
      if (t && t !== "\\" && t !== "\"") return true; // Keep real words
      if (w.endMs <= w.startMs) return false;
      if (w.startMs === 0 && w.endMs === 0) return false;
      return true; // Keep valid blank durations for merging
  });

  if(l.words.length < 2) return;

  // 2. Pass 1: Merge blanks into previous word
  const pass1 = [];
  l.words.forEach(w => {
    const t = (w.text || "").trim();
    const isBlank = !t || t === "\\";
    if(!isBlank) {
      pass1.push({...w});
    } else {
      if(pass1.length > 0) {
        pass1[pass1.length - 1].endMs = w.endMs;
      } else {
        pass1.push({...w, text: ""});
      }
    }
  });

  // 3. Pass 2: Merge leading blanks into the first real word
  let finalWs = pass1;
  const firstRealIdx = pass1.findIndex(w => (w.text || "").trim());
  if (firstRealIdx !== -1 && firstRealIdx > 0) {
      const startMs = pass1[0].startMs;
      finalWs = pass1.slice(firstRealIdx);
      finalWs[0].startMs = startMs;
  }
  
  l.words = finalWs;
  // Sync the line text to the remaining words
  l.text = joinLyricWords(l.words);
}
