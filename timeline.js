import { $, saveFileToDB, getFileFromDB, clearDB } from './db.js';
import { normalizeLines, drawWaveformForLine, decodeAudioForWaveform } from './init.js';
import { updateEditHighlighter, startEditSync, updateSelectionCount, centerActiveLine } from './editing.js';
import { S, pushHistory, saveSession, loadSession, pushModalHistory } from './state.js';
import { handleLyricsFile, showLRCLibModal } from './import-export.js';
import { posWord, bindDrag } from './drag.js';
import { getFlattenedWords, fmt } from './src/playback-shim.js';
function escapeHtml(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
import { subscribe as subscribePlayer, getState as getPlayerState } from './src/player/store.ts';
import * as playerService from './src/player/service.ts';
import { getWordTapIndex, setWordTapIndex, findTapIndexNearTime, getLineTapIndex, setLineTapIndex } from './src/player/word-tap-store.ts';
import { updateWordTapVisuals, setupWordTapClickHandler } from './word-tap.js';
import { getBindings, formatCombo } from './keybindings.js';
import * as config from './config.js';

// ── Render ──
export function renderTimeline() {
  normalizeLines(S.lines);
  const container = $('timeline-container');
  const oldScroll = container.scrollTop;
  const previouslySelected = new Set();
  document.querySelectorAll('.line-checkbox:checked').forEach(cb => {
    const tr = cb.closest('.timeline-track');
    if (tr) previouslySelected.add(Number(tr.id.replace('tc-', '')));
  });

  container.innerHTML = '';
  if(!S.lines.length){
    const tapKey = formatCombo(getBindings().word_tap || 't');
  container.innerHTML=`
      <div class="placeholder-text">
        <i class="fas fa-cloud-upload-alt" style="font-size: calc(64px + var(--font-offset)); margin-bottom: 12px; opacity: 0.5;"></i><br>
        Right click a song and choose "Edit Lyrics" to begin editing<br>
        <span style="font-size: calc(15px + var(--font-offset)); opacity:0.7;">(or Drag &amp; Drop files anywhere)</span>
        <div style="margin-top: 20px; font-weight: 500; color: var(--text-main); opacity: 0.8;">
            <i class="fas fa-hand-pointer" style="color:var(--accent);"></i> Drag words or boundaries to adjust timings
        </div>
        <div style="margin-top: 16px; color: var(--text-muted); display:inline-flex; align-items:center; flex-wrap:wrap; justify-content:center; gap:4px;">
            <span style="position:relative; display:inline-flex; align-items:center; gap:4px;">
                <svg style="position:absolute; inset:-4px; width:calc(100% + 8px); height:calc(100% + 8px); z-index:0; pointer-events:none;" viewBox="0 0 175 40" preserveAspectRatio="xMidYMid meet"><rect x="0" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="1" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="2" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="3" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="4" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="5" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="6" y="18" width="1" height="3" style="fill:var(--accent)"/><rect x="7" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="8" y="18" width="1" height="3" style="fill:var(--accent)"/><rect x="9" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="10" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="11" y="18" width="1" height="4" style="fill:var(--accent)"/><rect x="12" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="13" y="18" width="1" height="3" style="fill:var(--accent)"/><rect x="14" y="17" width="1" height="6" style="fill:var(--accent)"/><rect x="15" y="17" width="1" height="6" style="fill:var(--accent)"/><rect x="16" y="18" width="1" height="4" style="fill:var(--accent)"/><rect x="17" y="16" width="1" height="7" style="fill:var(--accent)"/><rect x="18" y="15" width="1" height="9" style="fill:var(--accent)"/><rect x="19" y="18" width="1" height="3" style="fill:var(--accent)"/><rect x="20" y="15" width="1" height="10" style="fill:var(--accent)"/><rect x="21" y="15" width="1" height="10" style="fill:var(--accent)"/><rect x="22" y="16" width="1" height="7" style="fill:var(--accent)"/><rect x="23" y="17" width="1" height="5" style="fill:var(--accent)"/><rect x="24" y="13" width="1" height="14" style="fill:var(--accent)"/><rect x="25" y="16" width="1" height="8" style="fill:var(--accent)"/><rect x="26" y="17" width="1" height="5" style="fill:var(--accent)"/><rect x="27" y="17" width="1" height="6" style="fill:var(--accent)"/><rect x="28" y="12" width="1" height="15" style="fill:var(--accent)"/><rect x="29" y="13" width="1" height="13" style="fill:var(--accent)"/><rect x="30" y="12" width="1" height="16" style="fill:var(--accent)"/><rect x="31" y="12" width="1" height="15" style="fill:var(--accent)"/><rect x="32" y="13" width="1" height="13" style="fill:var(--accent)"/><rect x="33" y="10" width="1" height="19" style="fill:var(--accent)"/><rect x="34" y="14" width="1" height="11" style="fill:var(--accent)"/><rect x="35" y="13" width="1" height="14" style="fill:var(--accent)"/><rect x="36" y="10" width="1" height="19" style="fill:var(--accent)"/><rect x="37" y="12" width="1" height="16" style="fill:var(--accent)"/><rect x="38" y="10" width="1" height="20" style="fill:var(--accent)"/><rect x="39" y="12" width="1" height="16" style="fill:var(--accent)"/><rect x="40" y="11" width="1" height="18" style="fill:var(--accent)"/><rect x="41" y="16" width="1" height="8" style="fill:var(--accent)"/><rect x="42" y="14" width="1" height="11" style="fill:var(--accent)"/><rect x="43" y="14" width="1" height="12" style="fill:var(--accent)"/><rect x="44" y="15" width="1" height="9" style="fill:var(--accent)"/><rect x="45" y="14" width="1" height="12" style="fill:var(--accent)"/><rect x="46" y="15" width="1" height="9" style="fill:var(--accent)"/><rect x="47" y="13" width="1" height="13" style="fill:var(--accent)"/><rect x="48" y="10" width="1" height="20" style="fill:var(--accent)"/><rect x="49" y="12" width="1" height="15" style="fill:var(--accent)"/><rect x="50" y="12" width="1" height="15" style="fill:var(--accent)"/><rect x="51" y="14" width="1" height="12" style="fill:var(--accent)"/><rect x="52" y="13" width="1" height="14" style="fill:var(--accent)"/><rect x="53" y="6" width="1" height="28" style="fill:var(--accent)"/><rect x="54" y="9" width="1" height="22" style="fill:var(--accent)"/><rect x="55" y="9" width="1" height="21" style="fill:var(--accent)"/><rect x="56" y="14" width="1" height="12" style="fill:var(--accent)"/><rect x="57" y="8" width="1" height="24" style="fill:var(--accent)"/><rect x="58" y="14" width="1" height="12" style="fill:var(--accent)"/><rect x="59" y="11" width="1" height="17" style="fill:var(--accent)"/><rect x="60" y="4" width="1" height="31" style="fill:var(--accent)"/><rect x="61" y="8" width="1" height="24" style="fill:var(--accent)"/><rect x="62" y="9" width="1" height="22" style="fill:var(--accent)"/><rect x="63" y="7" width="1" height="25" style="fill:var(--accent)"/><rect x="64" y="5" width="1" height="29" style="fill:var(--accent)"/><rect x="65" y="6" width="1" height="27" style="fill:var(--accent)"/><rect x="66" y="12" width="1" height="15" style="fill:var(--accent)"/><rect x="67" y="15" width="1" height="10" style="fill:var(--accent)"/><rect x="68" y="11" width="1" height="17" style="fill:var(--accent)"/><rect x="69" y="12" width="1" height="16" style="fill:var(--accent)"/><rect x="70" y="12" width="1" height="15" style="fill:var(--accent)"/><rect x="71" y="3" width="1" height="33" style="fill:var(--accent)"/><rect x="72" y="4" width="1" height="31" style="fill:var(--accent)"/><rect x="73" y="11" width="1" height="18" style="fill:var(--accent)"/><rect x="74" y="7" width="1" height="26" style="fill:var(--accent)"/><rect x="75" y="10" width="1" height="20" style="fill:var(--accent)"/><rect x="76" y="3" width="1" height="33" style="fill:var(--accent)"/><rect x="77" y="9" width="1" height="21" style="fill:var(--accent)"/><rect x="78" y="11" width="1" height="17" style="fill:var(--accent)"/><rect x="79" y="12" width="1" height="16" style="fill:var(--accent)"/><rect x="80" y="8" width="1" height="24" style="fill:var(--accent)"/><rect x="81" y="11" width="1" height="17" style="fill:var(--accent)"/><rect x="82" y="7" width="1" height="25" style="fill:var(--accent)"/><rect x="83" y="3" width="1" height="33" style="fill:var(--accent)"/><rect x="84" y="10" width="1" height="20" style="fill:var(--accent)"/><rect x="85" y="12" width="1" height="16" style="fill:var(--accent)"/><rect x="86" y="2" width="1" height="35" style="fill:var(--accent)"/><rect x="87" y="8" width="1" height="23" style="fill:var(--accent)"/><rect x="88" y="13" width="1" height="13" style="fill:var(--accent)"/><rect x="89" y="14" width="1" height="11" style="fill:var(--accent)"/><rect x="90" y="13" width="1" height="13" style="fill:var(--accent)"/><rect x="91" y="7" width="1" height="26" style="fill:var(--accent)"/><rect x="92" y="5" width="1" height="30" style="fill:var(--accent)"/><rect x="93" y="9" width="1" height="21" style="fill:var(--accent)"/><rect x="94" y="14" width="1" height="12" style="fill:var(--accent)"/><rect x="95" y="10" width="1" height="20" style="fill:var(--accent)"/><rect x="96" y="2" width="1" height="35" style="fill:var(--accent)"/><rect x="97" y="8" width="1" height="23" style="fill:var(--accent)"/><rect x="98" y="3" width="1" height="34" style="fill:var(--accent)"/><rect x="99" y="4" width="1" height="31" style="fill:var(--accent)"/><rect x="100" y="15" width="1" height="10" style="fill:var(--accent)"/><rect x="101" y="6" width="1" height="28" style="fill:var(--accent)"/><rect x="102" y="7" width="1" height="26" style="fill:var(--accent)"/><rect x="103" y="8" width="1" height="23" style="fill:var(--accent)"/><rect x="104" y="12" width="1" height="16" style="fill:var(--accent)"/><rect x="105" y="7" width="1" height="25" style="fill:var(--accent)"/><rect x="106" y="14" width="1" height="12" style="fill:var(--accent)"/><rect x="107" y="10" width="1" height="20" style="fill:var(--accent)"/><rect x="108" y="10" width="1" height="20" style="fill:var(--accent)"/><rect x="109" y="4" width="1" height="32" style="fill:var(--accent)"/><rect x="110" y="5" width="1" height="30" style="fill:var(--accent)"/><rect x="111" y="12" width="1" height="15" style="fill:var(--accent)"/><rect x="112" y="9" width="1" height="21" style="fill:var(--accent)"/><rect x="113" y="13" width="1" height="13" style="fill:var(--accent)"/><rect x="114" y="5" width="1" height="29" style="fill:var(--accent)"/><rect x="115" y="6" width="1" height="28" style="fill:var(--accent)"/><rect x="116" y="12" width="1" height="15" style="fill:var(--accent)"/><rect x="117" y="8" width="1" height="23" style="fill:var(--accent)"/><rect x="118" y="9" width="1" height="22" style="fill:var(--accent)"/><rect x="119" y="14" width="1" height="12" style="fill:var(--accent)"/><rect x="120" y="8" width="1" height="24" style="fill:var(--accent)"/><rect x="121" y="10" width="1" height="19" style="fill:var(--accent)"/><rect x="122" y="8" width="1" height="24" style="fill:var(--accent)"/><rect x="123" y="10" width="1" height="19" style="fill:var(--accent)"/><rect x="124" y="16" width="1" height="8" style="fill:var(--accent)"/><rect x="125" y="13" width="1" height="14" style="fill:var(--accent)"/><rect x="126" y="16" width="1" height="8" style="fill:var(--accent)"/><rect x="127" y="7" width="1" height="25" style="fill:var(--accent)"/><rect x="128" y="8" width="1" height="24" style="fill:var(--accent)"/><rect x="129" y="8" width="1" height="23" style="fill:var(--accent)"/><rect x="130" y="13" width="1" height="13" style="fill:var(--accent)"/><rect x="131" y="16" width="1" height="8" style="fill:var(--accent)"/><rect x="132" y="9" width="1" height="22" style="fill:var(--accent)"/><rect x="133" y="8" width="1" height="23" style="fill:var(--accent)"/><rect x="134" y="16" width="1" height="8" style="fill:var(--accent)"/><rect x="135" y="13" width="1" height="14" style="fill:var(--accent)"/><rect x="136" y="16" width="1" height="7" style="fill:var(--accent)"/><rect x="137" y="11" width="1" height="18" style="fill:var(--accent)"/><rect x="138" y="11" width="1" height="18" style="fill:var(--accent)"/><rect x="139" y="16" width="1" height="8" style="fill:var(--accent)"/><rect x="140" y="13" width="1" height="13" style="fill:var(--accent)"/><rect x="141" y="13" width="1" height="13" style="fill:var(--accent)"/><rect x="142" y="15" width="1" height="9" style="fill:var(--accent)"/><rect x="143" y="11" width="1" height="17" style="fill:var(--accent)"/><rect x="144" y="14" width="1" height="11" style="fill:var(--accent)"/><rect x="145" y="16" width="1" height="8" style="fill:var(--accent)"/><rect x="146" y="14" width="1" height="11" style="fill:var(--accent)"/><rect x="147" y="13" width="1" height="13" style="fill:var(--accent)"/><rect x="148" y="16" width="1" height="7" style="fill:var(--accent)"/><rect x="149" y="16" width="1" height="8" style="fill:var(--accent)"/><rect x="150" y="12" width="1" height="15" style="fill:var(--accent)"/><rect x="151" y="15" width="1" height="10" style="fill:var(--accent)"/><rect x="152" y="16" width="1" height="8" style="fill:var(--accent)"/><rect x="153" y="16" width="1" height="8" style="fill:var(--accent)"/><rect x="154" y="18" width="1" height="4" style="fill:var(--accent)"/><rect x="155" y="17" width="1" height="5" style="fill:var(--accent)"/><rect x="156" y="17" width="1" height="6" style="fill:var(--accent)"/><rect x="157" y="16" width="1" height="7" style="fill:var(--accent)"/><rect x="158" y="18" width="1" height="4" style="fill:var(--accent)"/><rect x="159" y="18" width="1" height="4" style="fill:var(--accent)"/><rect x="160" y="18" width="1" height="3" style="fill:var(--accent)"/><rect x="161" y="17" width="1" height="6" style="fill:var(--accent)"/><rect x="162" y="18" width="1" height="3" style="fill:var(--accent)"/><rect x="163" y="17" width="1" height="6" style="fill:var(--accent)"/><rect x="164" y="17" width="1" height="5" style="fill:var(--accent)"/><rect x="165" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="166" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="167" y="18" width="1" height="3" style="fill:var(--accent)"/><rect x="168" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="169" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="170" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="171" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="172" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="173" y="19" width="1" height="2" style="fill:var(--accent)"/><rect x="174" y="19" width="1" height="2" style="fill:var(--accent)"/></svg>
                <span style="position:relative; z-index:1; padding:5px 10px; border-radius:4px; background:var(--word-bg); border:1px solid var(--word-border); color:var(--text-main);">The</span>
                <span style="position:relative; z-index:1; padding:5px 10px; border-radius:4px; border:2px dashed var(--accent); background:color-mix(in srgb, var(--accent) 12%, transparent); box-shadow:0 0 12px var(--word-highlight), inset 0 0 12px var(--word-highlight); color:var(--text-main); animation:tapPulse 1s ease-in-out infinite;">dashed</span>
                <span style="position:relative; z-index:1; padding:5px 10px; border-radius:4px; background:var(--word-bg); border:1px solid var(--word-border); color:var(--text-main);">border</span>
            </span>
            shows which word <span style="color:var(--accent);">${tapKey}</span> will timestamp next as you tap along
        </div>
        <div style="margin-top: 12px; font-size: calc(15px + var(--font-offset)); opacity: 0.5;">
            Find more keyboard shortcuts in <i class="fas fa-cog" style="color:var(--accent);"></i> Settings
        </div>
      </div>`;
    return;
  }
  let tw=0;
  
  container.appendChild(createAddLineBtn(0));
  
  S.lines.forEach((line,idx) => {
    if(!line.words)line.words=[];
    tw += line.words.length;
    const ld = Math.max(0.05, (line.endMs - line.startMs)/1000);
    const tr = document.createElement('div');
    tr.className='timeline-track'; tr.id=`tc-${line.id}`;
    const isChecked = previouslySelected.has(line.id);
    const isExpanded = document.querySelector('.editor-container')?.classList.contains('expanded-mode');
    const perWord = config.get('per_word_timing', true);

    // Classify: normal, all-bg, or mixed (both main and bg). With per-word
    // timing off, every line renders as a single full-line box, but full bg
    // lines are still highlighted (every word is bg, or the whole text is
    // wrapped in parens for wordless lines).
    const bgEnabled = config.get('bg_vocals_enabled', true);
    const lineIsBg = perWord
        ? (bgEnabled && line.words && line.words.some(w => w.role === 'x-bg'))
        : (bgEnabled && (
            (line.words && line.words.length > 0 && line.words.every(w => w.role === 'x-bg')) ||
            (!(line.words && line.words.length > 0) && /^\(.+\)$/.test((line.text || "").trim()))
          ));
    const hasBg = lineIsBg;
    const hasMain = perWord ? (line.words && line.words.some(w => bgEnabled ? w.role !== 'x-bg' : true)) : !lineIsBg;
    const isMixed = hasBg && hasMain;
    const isAllBg = hasBg && !hasMain;
    if (isMixed) tr.classList.add('has-overlapping-words');
    if (isAllBg) tr.classList.add('all-bg');
    if (line.translationEnabled) tr.classList.add('has-translation');

    // Build controls (shared across layouts)
    const controlsHtml = `<input type="checkbox" class="line-checkbox" data-id="${line.id}" ${isChecked ? 'checked' : ''} style="cursor:pointer; margin-right:4px;" title="Select this line"><span style="color:var(--text-muted);font-size: calc(11px + var(--font-offset));width:14px">${idx+1}</span><button class="track-play-btn" data-start="${line.startMs}" data-end="${line.endMs}"><i class="fas fa-play" style="font-size: calc(9px + var(--font-offset));margin-left:1px"></i></button><div class="track-info">${fmt(line.startMs/1000)}</div>`;

    if (isExpanded) {
      // Expanded mode: content on top, controls below
      if (isMixed) {
        tr.innerHTML=`<div class="track-rows"><div class="track-content main-row" id="trk-${line.id}"><div class="playback-indicator" id="pi-${line.id}"></div></div><div class="track-content bg-row" id="trk-${line.id}-bg"><div class="playback-indicator playback-indicator-bg" id="pi-${line.id}-bg"></div></div></div><div class="track-bottom-row"><div class="track-controls">${controlsHtml}</div><div class="track-right"><div class="track-end-time">${fmt(line.endMs/1000)}</div><button class="icon-btn track-edit-btn" title="Edit Line Text"><i class="fas fa-edit"></i></button><button class="icon-btn track-delete-btn" title="Delete Line"><i class="fas fa-trash"></i></button></div></div>`;
      } else {
        tr.innerHTML=`<div class="track-content" id="trk-${line.id}"><div class="playback-indicator${isAllBg ? ' playback-indicator-bg' : ''}" id="pi-${line.id}"></div></div><div class="track-bottom-row"><div class="track-controls">${controlsHtml}</div><div class="track-right"><div class="track-end-time">${fmt(line.endMs/1000)}</div><button class="icon-btn track-edit-btn" title="Edit Line Text"><i class="fas fa-edit"></i></button><button class="icon-btn track-delete-btn" title="Delete Line"><i class="fas fa-trash"></i></button></div></div>`;
      }
    } else {
      // Compact mode
      if (isMixed) {
        tr.innerHTML=`<div class="track-controls">${controlsHtml}</div><div class="track-rows"><div class="track-content main-row" id="trk-${line.id}"><div class="playback-indicator" id="pi-${line.id}"></div></div><div class="track-content bg-row" id="trk-${line.id}-bg"><div class="playback-indicator playback-indicator-bg" id="pi-${line.id}-bg"></div></div></div><div class="track-end-time">${fmt(line.endMs/1000)}</div><button class="icon-btn track-edit-btn" title="Edit Line Text"><i class="fas fa-edit"></i></button><button class="icon-btn track-delete-btn" title="Delete Line"><i class="fas fa-trash"></i></button>`;
      } else {
        tr.innerHTML=`<div class="track-controls">${controlsHtml}</div><div class="track-content" id="trk-${line.id}"><div class="playback-indicator${isAllBg ? ' playback-indicator-bg' : ''}" id="pi-${line.id}"></div></div><div class="track-end-time">${fmt(line.endMs/1000)}</div><button class="icon-btn track-edit-btn" title="Edit Line Text"><i class="fas fa-edit"></i></button><button class="icon-btn track-delete-btn" title="Delete Line"><i class="fas fa-trash"></i></button>`;
      }
    }

    // Word rendering: determine which track-content containers to use
    const mainTc = isMixed ? tr.querySelector('.main-row') : tr.querySelector('.track-content');
    const bgTc = isMixed ? tr.querySelector('.bg-row') : null;
    if (mainTc) mainTc.dataset.lineId = line.id;
    if (bgTc) bgTc.dataset.lineId = line.id;

    const ws = (perWord && line.words && line.words.length > 0) ? line.words : [{ id: `pl-${line.id}`, text: (line.text || "").trim() || "[Empty]", startMs: line.startMs, endMs: line.endMs, isPl: true }];
    if (!perWord) {
      if (getLineTapIndex() < 0 && S.lines.length > 0) setLineTapIndex(0);
    } else if (getWordTapIndex() < 0 && getFlattenedWords().length > 0) {
      setWordTapIndex(0);
    }
    const wordTapTargetId = !perWord
      ? (getLineTapIndex() >= 0 && S.lines[getLineTapIndex()] ? `pl-${S.lines[getLineTapIndex()].id}` : -1)
      : (getWordTapIndex() >= 0 ? (getFlattenedWords()[getWordTapIndex()]?.word?.id ?? -1) : -1);
    ws.forEach(w => {
      const targetTc = (isMixed && w.role === 'x-bg') ? bgTc : mainTc;
      if (!targetTc) return;
      const el = document.createElement('div'); el.className='word-block' + (isAllBg || w.role === 'x-bg' ? ' bg-word' : ''); el.id=`w-${w.id}`;
      if(w.isPl) el.style.opacity = '0.7';
      if(w.id === wordTapTargetId) el.classList.add('word-tap-pending');
      const wText = (w.text || "").trim();
      const isActuallyBlank = !wText || wText === "\\" || wText === "[Empty]";
      if(isActuallyBlank) el.classList.add('blank-word');
      
      el.innerHTML=`<div class="resize-handle left"></div><div class="word-text">${escapeHtml(w.text || "")}</div><div class="word-duration">${((w.endMs-w.startMs)/1000).toFixed(3)}s</div><div class="resize-handle right"></div>`;
      targetTc.appendChild(el);
      posWord(el, w, line);
      bindDrag(el, w, line, targetTc, w.isPl);
    });
    
    container.appendChild(tr);

    // Translation toggle button (inserted next to edit/delete) + under-line input
    const editBtn = tr.querySelector('.track-edit-btn');
    if (editBtn) {
      const tBtn = document.createElement('button');
      tBtn.className = 'icon-btn track-translate-btn' + (line.translationEnabled ? ' active' : '');
      tBtn.title = 'Edit translation';
      tBtn.innerHTML = '<i class="fas fa-language"></i>';
      editBtn.parentNode.insertBefore(tBtn, editBtn);
      tBtn.onclick = () => {
        line.translationEnabled = !line.translationEnabled;
        tBtn.classList.toggle('active', line.translationEnabled);
        tr.classList.toggle('has-translation', line.translationEnabled);
        const inp = tr.querySelector('.line-translation-input');
        if (inp) inp.style.display = line.translationEnabled ? 'block' : 'none';
        pushHistory();
        document.dispatchEvent(new CustomEvent('lyrics-data-changed'));
      };
    }
    const tInput = document.createElement('input');
    tInput.type = 'text';
    tInput.className = 'line-translation-input';
    tInput.placeholder = 'Translation';
    tInput.spellcheck = false;
    tInput.value = line.translation || '';
    tInput.style.display = line.translationEnabled ? 'block' : 'none';
    tInput.addEventListener('input', () => {
      line.translation = tInput.value;
      document.dispatchEvent(new CustomEvent('lyrics-data-changed'));
    });
    tInput.addEventListener('change', () => {
      pushHistory();
    });
    tInput.addEventListener('keydown', (e) => e.stopPropagation());
    tInput.addEventListener('mousedown', (e) => e.stopPropagation());
    tr.appendChild(tInput);

    tr.querySelector('.track-play-btn').onclick = () => {
      const ps = getPlayerState();
      if (S.activeLineId === line.id && ps.isPlaying) {
        playerService.stop();
      } else {
        if (ps.repeat.mode === "line") {
          playerService.setRepeat("line", line.id, { startMs: line.startMs, endMs: line.endMs });
          playerService.seek(line.startMs);
        } else {
          playerService.seek(Math.max(0, line.startMs - 3000));
        }
        if (!ps.isPlaying) playerService.play();
        if (!perWord) {
          const li = S.lines.findIndex(l => l.id === line.id);
          if (li >= 0) { setLineTapIndex(li); updateWordTapVisuals(); }
        } else if (line.words && line.words.length >= 1) {
          const fw = getFlattenedWords();
          const idx = fw.findIndex(item => item.line.id === line.id && item.wordIdx === 0);
          if (idx >= 0) { setWordTapIndex(idx); updateWordTapVisuals(); }
        }
      }
    };
    tr.querySelector('.track-delete-btn').onclick = () => { S.lines=S.lines.filter(l=>l.id!==line.id); pushHistory(); renderTimeline(); };
    tr.querySelector('.track-edit-btn').onclick = () => {
      S.editingLine = line;
      const perWordNow = config.get('per_word_timing', true);
      $('edit-text-input').value = (perWordNow && line.words && line.words.length > 0)
        ? line.words.map(w => w.text || "\\").join(' ')
        : (line.text || "").replace(/\s+/g, ' ').trim();
      $('edit-keep-structure').checked = false;
      updateEditHighlighter();
      
      S.modalHistory = [];
      S.modalHistIdx = -1;
      pushModalHistory();

      $('edit-text-modal').style.display = 'flex';
      $('edit-text-input').focus();
      
      startEditSync();
    };

    // Editable line start/end times (typed with forced : and . formatting)
    const infoEl = tr.querySelector('.track-info');
    const endEl = tr.querySelector('.track-end-time');
    if (infoEl) infoEl.onclick = (e) => { e.stopPropagation(); makeTimeEditable(infoEl, line, 'start'); };
    if (endEl) endEl.onclick = (e) => { e.stopPropagation(); makeTimeEditable(endEl, line, 'end'); };

    container.appendChild(createAddLineBtn(idx+1));
  });

  if (S.audioBuffer && S.isWaveformEnabled) {
    observeWaveforms();
  }

  updateSelectionCount();
  $('timeline-container').scrollTop = oldScroll;
  container.onclick = setupWordTapClickHandler(container);}

export function observeWaveforms() {
  if (S.waveformObserver) S.waveformObserver.disconnect();
  S.waveformObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        const tc = entry.target;
        const lineId = Number(tc.dataset.lineId);
        const line = S.lines.find(l => l.id === lineId);
        if (line && S.audioBuffer && S.isWaveformEnabled) {
          const success = drawWaveformForLine(tc, line);
          if (success) {
            S.waveformObserver.unobserve(tc);
          }
        }
      }
    });
  }, { 
    root: $('timeline-container'), 
    rootMargin: '200px'
  });

  document.querySelectorAll('.track-content').forEach(tc => {
    S.waveformObserver.observe(tc);
  });
}

export function createAddLineBtn(idx) {
  const wr = document.createElement('div');
  wr.className = 'add-line-wrapper';
  wr.innerHTML = `<button class="add-line-btn" title="Add new line here"><i class="fas fa-plus"></i></button>`;
  wr.querySelector('button').onclick = () => insertBlankLine(idx);
  return wr;
}

export function insertBlankLine(idx) {
  let start = 0, end = 2000;
  if (idx === 0) {
    if (S.lines.length > 0) {
      end = S.lines[0].startMs;
      start = Math.max(0, end - 2000);
    }
  } else if (idx >= S.lines.length) {
    start = S.lines[S.lines.length-1].endMs;
    end = start + 2000;
    const trackDur = getPlayerState().track?.durationMs ?? 0;
    if (trackDur > 0 && end > trackDur) end = trackDur;
    if (end <= start) end = start + 2000;
  } else {
    start = S.lines[idx-1].endMs;
    end = S.lines[idx].startMs;
    if (end <= start) {
        end = start + 2000;
    }
  }
  const maxId = S.lines.reduce((max, l) => Math.max(max, l.id || 0), 0);
  const newLine = {
    id: maxId + 1,
    startMs: start,
    endMs: end,
    text: "",
    words: []
  };
  S.lines.splice(idx, 0, newLine);
  pushHistory();
  renderTimeline();
}

// ── Inline editing of a line's start/end time ──
// Click the start or end time to type a new value. Only digits are kept and
// the : and . separators are forced as you type, e.g. 0320445 -> 03:20.455.
function makeTimeEditable(el, line, field) {
    if (el.dataset.timeEditing) return;
    el.dataset.timeEditing = '1';
    el.contentEditable = 'true';
    el.classList.add('time-edit');

    const digitsOf = (s) => (s || '').replace(/\D+/g, '').slice(0, 7);
    const fmtMask = (d) => {
        let out = d.slice(0, 2);
        if (d.length > 2) out += ':' + d.slice(2, 4);
        if (d.length > 4) out += '.' + d.slice(4, 7);
        return out;
    };
    const placeCaretEnd = () => {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
    };
    const cleanup = () => {
        delete el.dataset.timeEditing;
        el.contentEditable = 'false';
        el.classList.remove('time-edit');
        el.removeEventListener('input', oninput);
        el.removeEventListener('keydown', onkeydown);
        el.removeEventListener('blur', onblur);
        document.removeEventListener('click', onClickAway);
    };
    const oninput = () => {
        const formatted = fmtMask(digitsOf(el.textContent));
        if (el.textContent !== formatted) {
            el.textContent = formatted;
            placeCaretEnd();
        }
    };
    const onkeydown = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); el.blur(); }
        else if (e.key === 'Escape') {
            el.textContent = fmt(line[field + 'Ms'] / 1000);
            cleanup();
            el.blur();
        }
    };
    const onblur = () => {
        if (!el.dataset.timeEditing) return;
        const d = digitsOf(el.textContent);
        const mm = parseInt(d.slice(0, 2) || '0', 10);
        const ss = parseInt(d.slice(2, 4) || '0', 10);
        const mmm = parseInt(d.slice(4, 7) || '0', 10);
        const newVal = mm * 60000 + ss * 1000 + mmm;
        cleanup();
        if (newVal !== line[field + 'Ms']) {
            line[field + 'Ms'] = newVal;
            pushHistory();
            renderTimeline();
        } else {
            el.textContent = fmt(line[field + 'Ms'] / 1000);
        }
    };
    const onClickAway = (e) => { if (!el.contains(e.target)) el.blur(); };

    el.addEventListener('input', oninput);
    el.addEventListener('keydown', onkeydown);
    el.addEventListener('blur', onblur);
    document.addEventListener('click', onClickAway);

    // Select existing text so typing replaces the current value
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
}

// ── Paste Full Translation (line-by-line match) ──
const PT_STRIP_TS = /^\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]\s*/;

function parsePastedTranslation() {
    const raw = ($('paste-translation-textarea').value || '').split('\n');
    const out = [];
    for (const r of raw) {
        out.push(r.replace(PT_STRIP_TS, '').trim());
    }
    while (out.length && out[out.length - 1] === '') out.pop();
    return out;
}

function currentLyricsText(line) {
    if (line.text) return line.text;
    if (line.words && line.words.length) return line.words.map(w => w.text || '').join(' ').trim();
    return '';
}

function renderPasteTranslationPreview() {
    const pasted = parsePastedTranslation();
    const lyrics = S.lines || [];
    const n = Math.max(lyrics.length, pasted.length);
    const lyricsCol = $('paste-lyrics-col');
    const pastedCol = $('paste-pasted-col');
    if (!lyricsCol || !pastedCol) return;
    lyricsCol.innerHTML = '';
    pastedCol.innerHTML = '';
    let filled = 0;
    for (let i = 0; i < n; i++) {
        const lRow = document.createElement('div');
        lRow.className = 'paste-translation-row';
        const pRow = document.createElement('div');
        pRow.className = 'paste-translation-row';
        if (i < lyrics.length) {
            lRow.textContent = currentLyricsText(lyrics[i]);
            lRow.title = 'Line ' + (i + 1) + ' of original';
        } else {
            lRow.classList.add('pt-missing-left');
            lRow.textContent = 'no line here';
        }
        if (i < pasted.length) {
            if (pasted[i]) {
                pRow.textContent = pasted[i];
                pRow.title = 'Line ' + (i + 1) + ' will be applied';
                if (i < lyrics.length) filled++;
                else pRow.classList.add('pt-extra');
            } else {
                pRow.classList.add('pt-blank');
                pRow.textContent = '(blank - skipped)';
            }
        } else {
            pRow.classList.add('pt-missing');
        }
        lyricsCol.appendChild(lRow);
        pastedCol.appendChild(pRow);
    }
    const count = $('paste-translation-count');
    if (count) {
        let msg = filled + ' of ' + lyrics.length + ' lines will be translated';
        if (pasted.length > lyrics.length) msg += ' · ' + (pasted.length - lyrics.length) + ' extra line(s) ignored';
        count.textContent = msg;
    }
}

function openPasteTranslationModal() {
    $('paste-translation-textarea').value = '';
    renderPasteTranslationPreview();
    $('paste-translation-modal').style.display = 'flex';
    $('paste-translation-textarea').focus();
}

function closePasteTranslationModal() {
    $('paste-translation-modal').style.display = 'none';
}

function applyPasteTranslation() {
    const pasted = parsePastedTranslation();
    let applied = 0;
    S.lines.forEach((line, i) => {
        const t = pasted[i];
        if (t) {
            line.translation = t;
            line.translationEnabled = true;
            applied++;
        }
    });
    closePasteTranslationModal();
    if (applied) {
        pushHistory();
        renderTimeline();
        document.dispatchEvent(new CustomEvent('lyrics-data-changed'));
    }
}

if ($('btn-paste-translation')) $('btn-paste-translation').onclick = openPasteTranslationModal;
if ($('paste-translation-close')) $('paste-translation-close').onclick = closePasteTranslationModal;
if ($('paste-translation-cancel')) $('paste-translation-cancel').onclick = closePasteTranslationModal;
if ($('paste-translation-apply')) $('paste-translation-apply').onclick = applyPasteTranslation;
if ($('paste-translation-textarea')) $('paste-translation-textarea').addEventListener('input', renderPasteTranslationPreview);
