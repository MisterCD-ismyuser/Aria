import { $ } from './db.js'
import { S, pushHistory, pushModalHistory, modalUndo, modalRedo, undo, redo, saveSession } from './state.js'
import { getBindings, formatCombo } from './keybindings.js'
import * as bridge from './bridge.js'
import * as config from './config.js'
import { detectBgRoles, syncBgRoles, tokenizeText, joinLyricWords } from './parser.js'

// Last non-zero volume - used by the 'mute' keybinding to remember what
// to restore on unmute. Kept here because it's keyboard-handler state,
// not player state.
let _lastVolume = 1;
// CD player volume is tracked separately from the library player so muting a
// disc never depends on what the library volume happened to be.
let _lastCdVolume = 1;

export function updateSelectionCount() {
    const cbs = document.querySelectorAll('.line-checkbox');
    const checked = document.querySelectorAll('.line-checkbox:checked');
    const master = $('check-all-lines');
    const label = master.parentElement.querySelector('span') || master.nextSibling;
    
    if (checked.length === 0) {
        master.checked = false;
        master.indeterminate = false;
        if (label) label.textContent = "Select All / None";
    } else if (checked.length === cbs.length) {
        master.checked = true;
        master.indeterminate = false;
        if (label) label.textContent = `Select All / None (${checked.length})`;
    } else {
        master.checked = false;
        master.indeterminate = true;
        if (label) label.textContent = `Select All / None (${checked.length})`;
    }
}

// ── Edit Text Modal ──
$('et-cancel').onclick = async () => {
    $('edit-text-modal').style.display = 'none';
    S.editingLine = null;
};

export function updateEditHighlighter() {
    const text = $('edit-text-input').value;
    const highlighted = text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\\/g, (m, offset, str) => {
            const prev = str[offset - 1];
            const next = str[offset + 1];
            const isStandalone = (!prev || /\s/.test(prev)) && (!next || /\s/.test(next));
            return isStandalone ? `<span class="marker-highlight">\\</span>` : '\\';
        });
    $('edit-text-backdrop').innerHTML = highlighted + (text.endsWith('\n') ? ' ' : '');
}

export let editSyncInterval = null;
export function startEditSync() {
    if (editSyncInterval) clearInterval(editSyncInterval);
    editSyncInterval = setInterval(() => {
        const input = $('edit-text-input');
        const backdrop = $('edit-text-backdrop');
        if (!input || !backdrop) return;
        if (backdrop.scrollTop !== input.scrollTop) backdrop.scrollTop = input.scrollTop;
        if (backdrop.scrollLeft !== input.scrollLeft) backdrop.scrollLeft = input.scrollLeft;
        
        // If modal closed, stop sync
        if ($('edit-text-modal').style.display === 'none') {
            clearInterval(editSyncInterval);
            editSyncInterval = null;
        }
    }, 32); 
}

$('edit-text-input').oninput = () => {
    updateEditHighlighter();
    // Debounce pushing to history or push on significant changes?
    // For now, push on every input but maybe debounced is better.
    pushModalHistory(); 
};
$('edit-text-input').onscroll = () => {
    $('edit-text-backdrop').scrollTop = $('edit-text-input').scrollTop;
    $('edit-text-backdrop').scrollLeft = $('edit-text-input').scrollLeft;
};

// Local Shortcuts
$('edit-text-input').onkeydown = (e) => {
    if (e.ctrlKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        e.stopPropagation();
        modalUndo();
    }
    if (e.ctrlKey && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) {
        e.preventDefault();
        e.stopPropagation();
        modalRedo();
    }
};

// Mouse-based text drag-and-drop for edit textarea
(function() {
    const input = $('edit-text-input');
    const dropCursor = $('edit-drop-cursor');
    let drag = null;

    // Get character index + visual position at a given screen coordinate
    function charPosAt(cx, cy) {
        const text = input.value;
        if (!text) return { idx: 0, x: 0, y: 0 };
        const cs = getComputedStyle(input);
        const rect = input.getBoundingClientRect();
        const padL = parseFloat(cs.paddingLeft), padT = parseFloat(cs.paddingTop);
        const bdrL = parseFloat(cs.borderLeftWidth), bdrT = parseFloat(cs.borderTopWidth);
        const relX = cx - rect.left - padL - bdrL + input.scrollLeft;
        const relY = cy - rect.top - padT - bdrT + input.scrollTop;

        const m = document.createElement('div');
        ['fontFamily','fontSize','fontWeight','fontStyle','lineHeight','letterSpacing',
         'wordSpacing','whiteSpace','wordWrap','overflowWrap','boxSizing'].forEach(p => m.style[p] = cs[p]);
        m.style.width = (input.clientWidth - padL - parseFloat(cs.paddingRight)) + 'px';
        m.style.position = 'fixed'; m.style.left = '-9999px'; m.style.top = '0';
        m.style.visibility = 'hidden'; m.style.height = 'auto';
        m.style.padding = '0'; m.style.border = 'none';
        document.body.appendChild(m);

        let best = 0, bestD = Infinity, bestX = 0, bestY = 0;
        for (let i = 0; i <= text.length; i++) {
            m.textContent = '';
            const sp = document.createElement('span');
            sp.textContent = text.substring(0, i);
            const mk = document.createElement('span');
            mk.textContent = '\u200b';
            m.appendChild(sp); m.appendChild(mk);
            m.appendChild(document.createTextNode(text.substring(i)));
            const mr = m.getBoundingClientRect(), mkr = mk.getBoundingClientRect();
            const charX = mkr.left - mr.left, charY = mkr.top - mr.top;
            const dx = charX - relX, dy = charY - relY;
            const d = Math.abs(dy) * 10000 + Math.abs(dx);
            if (d < bestD) { bestD = d; best = i; bestX = charX; bestY = charY; }
        }
        document.body.removeChild(m);
        // Convert back to screen-relative coords within the wrapper
        return { idx: best, x: padL + bdrL + bestX - input.scrollLeft, y: padT + bdrT + bestY - input.scrollTop };
    }

    function showDropCursor(x, y) {
        dropCursor.style.display = 'block';
        dropCursor.style.left = x + 'px';
        dropCursor.style.top = y + 'px';
    }

    function hideDropCursor() {
        dropCursor.style.display = 'none';
    }

    input.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        const s = input.selectionStart, ed = input.selectionEnd;
        if (s === ed) return;
        const { idx } = charPosAt(e.clientX, e.clientY);
        if (idx >= s && idx <= ed) {
            e.preventDefault();
            drag = { text: input.value.substring(s, ed), start: s, end: ed,
                     sx: e.clientX, sy: e.clientY, active: false };
        }
    });

    document.addEventListener('mousemove', (e) => {
        if (!drag) return;
        if (!drag.active && (Math.abs(e.clientX - drag.sx) > 3 || Math.abs(e.clientY - drag.sy) > 3)) {
            drag.active = true;
            input.style.cursor = 'grabbing';
        }
        if (drag.active) {
            const { idx, x, y } = charPosAt(e.clientX, e.clientY);
            if (idx < drag.start || idx > drag.end) {
                showDropCursor(x, y);
            } else {
                hideDropCursor();
            }
        }
    });

    document.addEventListener('mouseup', (e) => {
        if (!drag) return;
        input.style.cursor = '';
        hideDropCursor();
        if (drag.active) {
            const { idx: dropPos } = charPosAt(e.clientX, e.clientY);
            const { text: dragged, start: os, end: oe } = drag;
            if (dropPos < os || dropPos > oe) {
                const val = input.value;
                let nv, cur;
                if (dropPos < os) {
                    nv = val.substring(0, dropPos) + dragged + val.substring(dropPos, os) + val.substring(oe);
                    cur = dropPos + dragged.length;
                } else {
                    nv = val.substring(0, os) + val.substring(oe, dropPos) + dragged + val.substring(dropPos);
                    cur = dropPos - (oe - os) + dragged.length;
                }
                input.value = nv;
                input.setSelectionRange(cur - dragged.length, cur);
                updateEditHighlighter();
                pushModalHistory();
            }
        } else {
            const { idx } = charPosAt(e.clientX, e.clientY);
            input.setSelectionRange(idx, idx);
        }
        drag = null;
    });
})();

// Sync highlighter on other interactions
['change', 'blur'].forEach(evt => {
    $('edit-text-input').addEventListener(evt, () => {
        setTimeout(() => { updateEditHighlighter(); }, 10);
    });
});

$('btn-edit-undo').onclick = modalUndo;
$('btn-edit-redo').onclick = modalRedo;

$('btn-insert-blank').onclick = () => {
    const input = $('edit-text-input');
    const start = input.selectionStart;
    const end = input.selectionEnd;
    const text = input.value;
    const insert = " \\ ";
    input.value = text.substring(0, start) + insert + text.substring(end);
    updateEditHighlighter();
    pushModalHistory();
    input.focus();
    input.selectionStart = input.selectionEnd = start + insert.length;
};

$('btn-remove-blank').onclick = () => {
    const input = $('edit-text-input');
    // Remove \ and up to one space on each side to cleanly rejoin split words like "ente \ rpr \ ise"
    input.value = input.value.replace(/\s?[\\]\s?/g, '').replace(/\s+/g, ' ').trim();
    updateEditHighlighter();
    pushModalHistory();
    input.focus();
};

$('btn-join-words').onclick = () => {
    const input = $('edit-text-input');
    const start = input.selectionStart;
    const end = input.selectionEnd;
    
    if (start !== end) {
        // Join only selected text
        const selectedText = input.value.substring(start, end);
        const joined = selectedText.replace(/\s+/g, '');
        input.value = input.value.substring(0, start) + joined + input.value.substring(end);
        // Restore selection to the joined part
        input.setSelectionRange(start, start + joined.length);
    } else {
        // Join all text (existing behavior)
        input.value = input.value.replace(/\s+/g, '');
    }
    
    updateEditHighlighter();
    pushModalHistory();
    input.focus();
};


$('sw-inc').onclick = async () => {
    const el = $('split-word-index');
    if (el.disabled) return;
    const val = parseInt(el.value) || 1;
    const max = parseInt(el.max) || 999;
    if (val < max) {
        el.value = val + 1;
        const {updateSplitPreview}=await import('./tools.js');updateSplitPreview();
    }
};
$('sw-dec').onclick = async () => {
    const el = $('split-word-index');
    if (el.disabled) return;
    const val = parseInt(el.value) || 1;
    if (val > 1) {
        el.value = val - 1;
        const {updateSplitPreview}=await import('./tools.js');updateSplitPreview();
    }
};

$('et-apply').onclick = async () => {
  const rawInput = $('edit-text-input').value.trim();
  const {renderTimeline}=await import('./script.js');
  if (S.editingLine) {
    // Background vocals keep their (parens) in the text AND get role: x-bg.
    // detectBgRoles marks fully-wrapped (word) tokens and multi-token
    // parenthetical runs (e.g. "(My dad's lost it!)"). Parens are NEVER stripped.
    const bgEnabled = config.get('bg_vocals_enabled', true);
    const inputVal = rawInput;
    // Fix tokenization: ensure \ and " are treated as separate tokens even if attached to words
    const newTokens = tokenizeText(inputVal.replace(/([\\])/g, ' $1 '));
    const tokenRoles = bgEnabled ? detectBgRoles(newTokens) : [];
    const finalText = (ws) => joinLyricWords(ws);
    const oldWords = (S.editingLine.words && S.editingLine.words.length > 0)
        ? S.editingLine.words
        : tokenizeText(S.editingLine.text).map((t, i, arr) => {
            const p = (S.editingLine.endMs - S.editingLine.startMs) / arr.length;
            return {
                id: `tmp-${Date.now()}-${i}`,
                text: t,
                startMs: Math.round(S.editingLine.startMs + p * i),
                endMs: Math.round(S.editingLine.startMs + p * (i + 1))
            };
        });

    const keepStructure = $('edit-keep-structure').checked;

    const carryFx = (oldW, newW) => {
        if (!oldW) return newW;
        return newW;
    };

    // 1. Case: Word counts match
    if (newTokens.length === oldWords.length) {
        let resultWords;

        if (keepStructure) {
            // ON: Sequential - slot N keeps its timestamp, text changes
            resultWords = oldWords.map((w, i) => ({
                ...w,
                text: (newTokens[i] === '\\') ? "" : newTokens[i],
                ...(tokenRoles[i] ? { role: tokenRoles[i] } : {})
            }));
        } else {
            // OFF (default): Smart - words carry their DURATION to new positions
            const usedOld = new Set();
            const matched = new Array(newTokens.length).fill(null);

            // First pass: Match identical words (case-insensitive)
            newTokens.forEach((t, i) => {
                const text = (t === '\\') ? "" : t;
                const matchIdx = oldWords.findIndex((ow, idx) =>
                    !usedOld.has(idx) && ow.text.toLowerCase() === text.toLowerCase()
                );
                if (matchIdx !== -1) {
                    matched[i] = carryFx(oldWords[matchIdx], {
                        text: text,
                        duration: oldWords[matchIdx].endMs - oldWords[matchIdx].startMs,
                        id: oldWords[matchIdx].id,
                        ...(tokenRoles[i] ? { role: tokenRoles[i] } : {})
                    });
                    usedOld.add(matchIdx);
                }
            });

            // Second pass: Fill unmatched with remaining old words' durations
            const remainingOld = oldWords.filter((_, idx) => !usedOld.has(idx));
            let remIdx = 0;
            newTokens.forEach((t, i) => {
                if (!matched[i]) {
                    const text = (t === '\\') ? "" : t;
                    if (remIdx < remainingOld.length) {
                        matched[i] = carryFx(remainingOld[remIdx], {
                            text: text,
                            duration: remainingOld[remIdx].endMs - remainingOld[remIdx].startMs,
                            id: remainingOld[remIdx].id,
                            ...(tokenRoles[i] ? { role: tokenRoles[i] } : {})
                        });
                        remIdx++;
                    } else {
                        matched[i] = { text: text, duration: 50, id: Date.now() + i, ...(tokenRoles[i] ? { role: tokenRoles[i] } : {}) };
                    }
                }
            });

            // Place words sequentially, preserving proportional durations
            const lineStart = oldWords[0].startMs;
            const lineEnd = oldWords[oldWords.length - 1].endMs;
            const totalSpan = lineEnd - lineStart;
            const totalDur = matched.reduce((sum, m) => sum + m.duration, 0);
            let cursor = lineStart;

            resultWords = matched.map((m) => {
                const dur = (totalDur > 0) ? (m.duration / totalDur) * totalSpan : totalSpan / matched.length;
                const word = carryFx(m, {
                    id: m.id,
                    text: m.text,
                    startMs: Math.round(cursor),
                    endMs: Math.round(cursor + dur),
                    ...(m.role ? { role: m.role } : {})
                });
                cursor = word.endMs;
                return word;
            });
            // Snap last word to exact line boundary
            resultWords[resultWords.length - 1].endMs = lineEnd;
        }

        S.editingLine.words = resultWords;
        // Re-derive roles from the final text so removing parens clears x-bg
        // (and adding parens marks it), regardless of the edit path.
        syncBgRoles(S.editingLine.words, bgEnabled);
        S.editingLine.text = finalText(resultWords);
        pushHistory(); renderTimeline();
        $('edit-text-modal').style.display = 'none'; S.editingLine = null;
        return;
    }

    // 2. Case: Keep Structure (Different word counts)
    if (keepStructure) {
        const resultWords = [];
        newTokens.forEach((t, i) => {
            const text = (t === '\\') ? "" : t;
            if (i < oldWords.length) {
                resultWords.push({ ...oldWords[i], text: text, ...(tokenRoles[i] ? { role: tokenRoles[i] } : {}) });
            } else {
                const last = resultWords[resultWords.length - 1];
                const start = last ? last.endMs : (oldWords.length ? oldWords[oldWords.length-1].endMs : S.editingLine.startMs);
                resultWords.push({ id: Date.now() + i, text: text, startMs: start, endMs: Math.max(start + 100, S.editingLine.endMs), ...(tokenRoles[i] ? { role: tokenRoles[i] } : {}) });
            }
        });
        for (let i = newTokens.length; i < oldWords.length; i++) {
            resultWords.push({ ...oldWords[i], text: "" });
        }
        S.editingLine.words = resultWords;
        syncBgRoles(S.editingLine.words, bgEnabled);
        S.editingLine.text = finalText(resultWords);
        pushHistory(); renderTimeline();
        $('edit-text-modal').style.display = 'none'; S.editingLine = null;
        return;
    }

    // 3. Case: Smart Alignment (LCS - Different word counts)
    function getLCS(arr1, arr2) {
        const n = arr1.length, m = arr2.length;
        const dp = Array.from({length: n+1}, () => Array(m+1).fill(0));
        for (let i=1; i<=n; i++) {
            for (let j=1; j<=m; j++) {
                const w1 = arr1[i-1].text.toLowerCase();
                const w2 = arr2[j-1].toLowerCase();
                const isMatch = (w1 === w2) || (w1 === "" && (w2 === "\\"));
                if (isMatch) dp[i][j] = dp[i-1][j-1] + 1;
                else dp[i][j] = Math.max(dp[i-1][j], dp[i][j-1]);
            }
        }
        const res = []; let i=n, j=m;
        while (i>0 && j>0) {
            const w1 = arr1[i-1].text.toLowerCase();
            const w2 = arr2[j-1].toLowerCase();
            const isMatch = (w1 === w2) || (w1 === "" && (w2 === "\\"));
            if (isMatch) {
                res.unshift({oldIdx: i-1, newIdx: j-1}); i--; j--;
            } else if (dp[i-1][j] > dp[i][j-1]) i--; else j--;
        }
        return res;
    }

    const anchors = getLCS(oldWords, newTokens);
    const resultWords = [];

    // Add virtual anchors at start/end
    const fullAnchors = [
        {oldIdx: -1, newIdx: -1, endMs: S.editingLine.startMs},
        ...anchors.map(a => ({...a, startMs: oldWords[a.oldIdx].startMs, endMs: oldWords[a.oldIdx].endMs})),
        {oldIdx: oldWords.length, newIdx: newTokens.length, startMs: S.editingLine.endMs}
    ];

    for (let i = 0; i < fullAnchors.length - 1; i++) {
        const curr = fullAnchors[i], next = fullAnchors[i+1];

        // Add current anchor if it's real
        if (curr.oldIdx !== -1) {
            resultWords.push({
                ...oldWords[curr.oldIdx],
                text: (newTokens[curr.newIdx] === "\\") ? "" : newTokens[curr.newIdx],
                ...(tokenRoles[curr.newIdx] ? { role: tokenRoles[curr.newIdx] } : {})
            });
        }

        // Process gap between current and next anchor
        const oldGapStart = curr.oldIdx === -1 ? curr.endMs : oldWords[curr.oldIdx].endMs;
        const oldGapEnd = next.oldIdx === oldWords.length ? next.startMs : oldWords[next.oldIdx].startMs;

        const oldInGap = oldWords.slice(curr.oldIdx + 1, next.oldIdx);
        const newInGap = newTokens.slice(curr.newIdx + 1, next.newIdx);

        if (newInGap.length > 0) {
            if (oldInGap.length > 0) {
                // If we have both, map them proportionally
                const spanStart = oldInGap[0].startMs;
                const spanEnd = oldInGap[oldInGap.length - 1].endMs;
                const dur = spanEnd - spanStart;
                const perW = dur / newInGap.length;
                newInGap.forEach((t, idx) => {
                    const isBlank = (t === "\\");
                    const newIdx = curr.newIdx + 1 + idx;
                    const base = {
                        id: oldInGap[idx] ? oldInGap[idx].id : (Date.now() + Math.random()),
                        text: isBlank ? "" : t,
                        startMs: Math.round(spanStart + perW * idx),
                        endMs: Math.round(spanStart + perW * (idx + 1)),
                        ...(tokenRoles[newIdx] ? { role: tokenRoles[newIdx] } : {})
                    };
                    resultWords.push(oldInGap[idx] ? carryFx(oldInGap[idx], base) : base);
                });
            } else {
                // Pure insertion: Steal space from neighbors (prev and next)
                const newWordMin = 50;
                const existingWordMin = 20;

                const minNeeded = newWordMin * newInGap.length;
                let insertStart = oldGapStart;
                let insertEnd = oldGapEnd;
                let available = insertEnd - insertStart;

                if (available < minNeeded) {
                    const toSteal = minNeeded - available;
                    const prev = resultWords.length > 0 ? resultWords[resultWords.length - 1] : null;
                    const nWord = next.oldIdx < oldWords.length ? oldWords[next.oldIdx] : null;

                    const prevCap = prev ? Math.max(0, (prev.endMs - prev.startMs) - existingWordMin) : 0;
                    const nextCap = nWord ? Math.max(0, (nWord.endMs - nWord.startMs) - existingWordMin) : 0;
                    const totalCap = prevCap + nextCap;

                    if (totalCap > 0) {
                        const prevSteal = (prevCap / totalCap) * toSteal;
                        const nextSteal = (nextCap / totalCap) * toSteal;

                        if (prev) {
                            prev.endMs -= prevSteal;
                            insertStart = prev.endMs;
                        }
                        if (nWord) {
                            nWord.startMs += nextSteal;
                            insertEnd = nWord.startMs;
                            fullAnchors[i+1].startMs = nWord.startMs;
                        }
                    }
                }

                // Recalculate available and perW after stealing
                available = Math.max(minNeeded, insertEnd - insertStart);
                const perW = available / newInGap.length;
                newInGap.forEach((t, idx) => {
                    const isBlank = (t === "\\");
                    const newIdx = curr.newIdx + 1 + idx;
                    resultWords.push({
                        id: Date.now() + Math.random(),
                        text: isBlank ? "" : t,
                        startMs: Math.round(insertStart + perW * idx),
                        endMs: Math.round(insertStart + perW * (idx + 1)),
                        ...(tokenRoles[newIdx] ? { role: tokenRoles[newIdx] } : {})
                    });
                });
            }
        } else if (oldInGap.length > 0) {
            // Words were deleted in the text modal.
            // Merge their duration into the preceding word (curr or last in resultWords)
            const lastWord = resultWords.length > 0 ? resultWords[resultWords.length - 1] : null;
            if (lastWord) {
                lastWord.endMs = oldInGap[oldInGap.length - 1].endMs;
            } else if (next.oldIdx < oldWords.length) {
                // If no previous word, expand the next anchor's start
                oldWords[next.oldIdx].startMs = oldGapStart;
                fullAnchors[i+1].startMs = oldGapStart;
            }
        }
    }

    S.editingLine.words = resultWords;
    syncBgRoles(S.editingLine.words, bgEnabled);
    S.editingLine.text = finalText(resultWords);
    pushHistory(); renderTimeline();
  }
  $('edit-text-modal').style.display = 'none';
  S.editingLine = null;
};

// ── Undo/Redo Buttons ──
$('btn-undo').onclick=undo;
$('btn-redo').onclick=redo;
updateUndoRedoTitles();

function updateUndoRedoTitles() {
    const bindings = getBindings();
    const u = formatCombo(bindings.undo || 'Ctrl+Z');
    const r = formatCombo(bindings.redo || 'Ctrl+Y');
    const undoBtn = $('btn-undo');
    const redoBtn = $('btn-redo');
    if (undoBtn) undoBtn.title = `Undo (${u})`;
    if (redoBtn) redoBtn.title = `Redo (${r})`;
    const editUndo = $('btn-edit-undo');
    const editRedo = $('btn-edit-redo');
    if (editUndo) editUndo.title = `Undo (${u})`;
    if (editRedo) editRedo.title = `Redo (${r})`;
}

// ── View Mode Toggle ──
export function setViewMode(mode) {
    const container = document.querySelector('.editor-container');
    if (!container) return;
    if (mode === 'compact') {
        container.classList.remove('expanded-mode');
        $('editor-view-compact').classList.add('active');
        $('editor-view-expanded').classList.remove('active');
    } else {
        container.classList.add('expanded-mode');
        $('editor-view-expanded').classList.add('active');
        $('editor-view-compact').classList.remove('active');
    }
    config.set('editor_view_mode', mode);
    import('./timeline.js').then(m => m.renderTimeline());
}

$('editor-view-expanded').onclick = () => setViewMode('default');
$('editor-view-compact').onclick = () => setViewMode('compact');

// Restore saved view mode once config is loaded. This runs on bridge-ready,
// but config.load() happens inside onBridgeReady which fires AFTER this
// listener (editing.js is imported before app.js's own listener), so config
// isn't populated yet - retry until it is.
let _viewModeRetries = 0;
const applySavedViewMode = () => {
    if (!config.isLoaded()) {
        if (_viewModeRetries++ < 40) setTimeout(applySavedViewMode, 25);
        return;
    }
    const savedViewMode = config.get('editor_view_mode', 'compact');
    if (savedViewMode !== 'compact') setViewMode('default');
};
if (typeof window !== 'undefined' && window.bridgeReady) {
    setTimeout(applySavedViewMode, 0);
} else {
    document.addEventListener('bridge-ready', applySavedViewMode, { once: true });
}

// ── Highlight Toggle ──
$('btn-toggle-waveform').onclick = async () => {
    S.isWaveformEnabled = !S.isWaveformEnabled;
    const btn = $('btn-toggle-waveform');
    btn.style.color = S.isWaveformEnabled ? 'var(--accent)' : 'var(--text-muted)';
    S.waveformCache.clear(); // Clear cache to force redraw or hide
    const {renderTimeline}=await import('./script.js');
    renderTimeline();
    saveSession();
    import('./export.js').then(m => m.syncFormatSelector()).catch(() => {});
};

$('btn-toggle-highlight').onclick = async () => {
    S.isWordHighlightEnabled = !S.isWordHighlightEnabled;
    $('btn-toggle-highlight').style.color = S.isWordHighlightEnabled ? 'var(--accent)' : 'var(--text-muted)';
};

$('bg-toggle').onchange = async () => {
    const checked = $('bg-toggle').checked;
    config.set('bg_vocals_enabled', checked);
    document.dispatchEvent(new CustomEvent('bg-styling-changed'));
    const {renderTimeline}=await import('./script.js');
    renderTimeline();
    import('./export.js').then(m => m.syncFormatSelector()).catch(() => {});
};
// Initialize BG toggle from config
const bgToggle = $('bg-toggle');
const syncBgToggle = () => { if (bgToggle) bgToggle.checked = config.get('bg_vocals_enabled', true); };
syncBgToggle();

// ── Per-Word Timing Toggle ──
$('per-word-timing').onchange = async () => {
    const checked = $('per-word-timing').checked;
    config.set('per_word_timing', checked);
    const {renderTimeline}=await import('./script.js');
    renderTimeline();
    saveSession();
    document.dispatchEvent(new CustomEvent('lyrics-data-changed'));
};
// Initialize Per-Word Timing toggle from config
const perWordToggle = $('per-word-timing');
const syncPerWordToggle = () => { if (perWordToggle) perWordToggle.checked = config.get('per_word_timing', true); };
syncPerWordToggle();

// Config is populated on bridge-ready; re-sync the toggles once it loads so a
// saved state isn't overridden by the default (checked) value. bridge-ready
// fires BEFORE app.js's onBridgeReady calls config.load(), so the toggle sync
// must wait for config-loaded (dispatched right after load). The initial
// syncPerWordToggle() above only covers the pre-bridge default.
const syncEditorToggles = () => { syncBgToggle(); syncPerWordToggle(); };
document.addEventListener('config-loaded', syncEditorToggles, { once: true });

// ── Prev/Next Line ──
export function centerActiveLine() {
    const active = document.querySelector('.timeline-track.active');
    if (active) {
        active.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
}


export async function jumpLines(delta) {
    if(!S.lines.length) return;
    let activeIdx = -1;
    const { getState } = await import('./src/player/store.ts');
    const pos = getState().positionMs;
    for(let i=0; i<S.lines.length; i++) {
        if(S.lines[i].startMs <= pos + 50) activeIdx = i;
        else break;
    }
    let targetIdx = activeIdx + delta;
    if(targetIdx < 0) targetIdx = 0;
    if(targetIdx >= S.lines.length) targetIdx = S.lines.length - 1;

    // For single line jumps from a state where no line is "active" yet (positionMs < first line)
    // and we press "Next", it should go to index 0.
    if (activeIdx === -1 && delta > 0) targetIdx = delta - 1;

    const { seek } = await import('./src/player/service.ts');
    seek(S.lines[targetIdx].startMs);
    setTimeout(centerActiveLine, 50);
}

// ── Keyboard Shortcuts ──

// Which player the playback hotkeys should drive - radio, CD, audiobook, or
// music - based on whichever global player bar is currently shown (mirrors
// global-bar.ts checkMode).
async function activePlaybackMode() {
  if (document.body.classList.contains('radio-active')) return 'radio';
  try {
    const { getCdState } = await import('./src/player/cd-store.ts');
    if (getCdState().playerActive) return 'cd';
  } catch (_) {}
  try {
    const { getAudiobookState } = await import('./src/player/audiobook-queue.ts');
    if (getAudiobookState().mode === 'playing') return 'audiobook';
  } catch (_) {}
  return 'music';
}

async function musicPrevTrack() {
  const store = await import('./src/player/store.ts');
  const st = store.getState();
  if (config.get('previous_restart', false) && st.track && st.positionMs > 2000) {
    const ps = await import('./src/player/service.ts');
    ps.seek(0);
    return;
  }
  const queue = await import('./src/player/queue.ts');
  if (!queue.hasPrevious()) return;
  const { skipAutoAdvance } = await import('./src/player/bridge-adapter.ts');
  skipAutoAdvance();
  const item = queue.previous();
  if (item) {
    const { playItem } = await import('./src/player/queue-actions.ts');
    playItem(item);
  }
}

async function musicNextTrack() {
  const queue = await import('./src/player/queue.ts');
  if (!queue.hasUpcoming()) return;
  const { skipAutoAdvance } = await import('./src/player/bridge-adapter.ts');
  skipAutoAdvance();
  const item = queue.advance();
  if (item) {
    const { playItem } = await import('./src/player/queue-actions.ts');
    playItem(item);
  }
}

async function audiobookNextChapter() {
  const { getAudiobookState } = await import('./src/player/audiobook-queue.ts');
  const st = getAudiobookState();
  if (st.bookId === null || st.currentChapterIndex + 1 >= st.chapters.length) return;
  const { playChapter } = await import('./src/player/audiobook-queue-actions.ts');
  await playChapter(st.currentChapterIndex + 1, 0);
}

async function audiobookPrevChapter() {
  const { getAudiobookState } = await import('./src/player/audiobook-queue.ts');
  const st = getAudiobookState();
  if (st.bookId === null || st.currentChapterIndex <= 0) return;
  const { playChapter } = await import('./src/player/audiobook-queue-actions.ts');
  await playChapter(st.currentChapterIndex - 1, 0);
}

window.addEventListener('keydown', async e => {
  // Escape is always handled - closes modals
  if (e.key === 'Escape') {
    $('split-line-modal').style.display = 'none';
    $('edit-text-modal').style.display = 'none';
    $('format-text-modal').style.display = 'none';
    $('jump-word-modal').style.display = 'none';
    $('settings-modal').style.display = 'none';
    if (document.activeElement === $('search-input')) {
      $('search-input').blur();
    }
    return;
  }

  // Don't intercept when typing in inputs or content-editable fields (e.g. the
  // inline start/end time editor in the timeline) - except Escape handled above.
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable) return;

  const combo = (() => {
    const parts = [];
    if (e.ctrlKey || e.metaKey) parts.push('mod');
    if (e.shiftKey) parts.push('shift');
    if (e.altKey) parts.push('alt');
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return null;
    parts.push(e.key === ' ' ? 'Space' : e.key);
    return parts.join('+');
  })();
  if (!combo) return;

  const bindings = getBindings();
  const matched = Object.entries(bindings).find(([, v]) => v.toLowerCase() === combo.toLowerCase());
  if (!matched) return;

  const action = matched[0];
  e.preventDefault();

  // Lyrics-editor hotkeys only act when the editor page is open.
  const inEditor = (window.location.hash || "").startsWith("#/editor");
  const EDITOR_ONLY_ACTIONS = new Set([
    "repeat_word", "repeat_line", "word_tap", "prev_word", "next_word",
    "nudge_back", "nudge_forward", "add_line", "delete_selected",
    "prev_line", "next_line", "first_line", "last_line", "page_up", "page_down",
    "undo", "redo", "search",
  ]);
  if (!inEditor && EDITOR_ONLY_ACTIONS.has(action)) return;

  // ── Action dispatch ──
  switch (action) {
    // Playback
    case 'play_pause': {
      const mode = await activePlaybackMode();
      if (mode === 'radio') { const rb = await import('./src/ui/radio-browser.ts'); rb.toggleRadio(); }
      else if (mode === 'cd') { const cd = await import('./src/player/cd-actions.ts'); cd.toggleCdPlay(); }
      else if (mode === 'audiobook') { const ab = await import('./src/player/audiobook-queue-actions.ts'); ab.togglePlayPause(); }
      else { const ps = await import('./src/player/service.ts'); ps.togglePlay(); }
      break;
    }
    case 'stop': {
      const mode = await activePlaybackMode();
      if (mode === 'radio') { const rb = await import('./src/ui/radio-browser.ts'); rb.stopRadio(); }
      else if (mode === 'cd') { const cd = await import('./src/player/cd-actions.ts'); cd.stopCd(); }
      else if (mode === 'audiobook') { const ab = await import('./src/player/audiobook-queue-actions.ts'); ab.stopAudiobook(); }
      else { const ps = await import('./src/player/service.ts'); ps.stop(); }
      break;
    }
    case 'prev_track': {
      const mode = await activePlaybackMode();
      if (mode === 'cd') {
        const { prevCd } = await import('./src/player/cd-actions.ts');
        prevCd();
      } else if (mode === 'audiobook') {
        await audiobookPrevChapter();
      } else if (mode === 'music') {
        await musicPrevTrack();
      }
      break;
    }
    case 'next_track': {
      const mode = await activePlaybackMode();
      if (mode === 'cd') {
        const { nextCd } = await import('./src/player/cd-actions.ts');
        nextCd();
      } else if (mode === 'audiobook') {
        await audiobookNextChapter();
      } else if (mode === 'music') {
        await musicNextTrack();
      }
      break;
    }
    case 'mute': {
      const mode = await activePlaybackMode();
      if (mode === 'cd') {
        const { getCdState } = await import('./src/player/cd-store.ts');
        const { setCdVolume } = await import('./src/player/cd-actions.ts');
        const st = getCdState();
        if (st.volume > 0) { _lastCdVolume = st.volume; setCdVolume(0); }
        else { setCdVolume(_lastCdVolume || 1); }
      } else if (mode === 'audiobook') {
        const ab = await import('./src/player/audiobook-queue-actions.ts');
        ab.toggleAudiobookMute();
      } else {
        const ps = await import('./src/player/service.ts');
        const st = (await import('./src/player/store.ts')).getState();
        if (st.volume > 0) { _lastVolume = st.volume; ps.setVolume(0); }
        else { ps.setVolume(_lastVolume); }
      }
      break;
    }
    case 'word_tap': { const wt=await import('./word-tap.js'); wt.wordTapSetTimestamp(); break; }
    case 'prev_word': { const wt=await import('./word-tap.js'); wt.prevWord(); break; }
    case 'next_word': { const wt=await import('./word-tap.js'); wt.nextWord(); break; }

    // Tools
    case 'search': $('search-input').focus(); break;
    case 'repeat_word': {
        const ps=await import('./src/player/service.ts');
        const st=(await import('./src/player/store.ts')).getState();
        if (st.repeat.mode === "word") { ps.setRepeat("off"); break; }
        const pos = st.positionMs;
        for (const l of S.lines) {
            if (!l.words) continue;
            for (const w of l.words) {
                if (pos >= w.startMs && pos < w.endMs) {
                    ps.setRepeat("word", null, { startMs: w.startMs, endMs: w.endMs });
                    break;
                }
            }
            if (st.repeat.mode === "word") break;
        }
        break;
    }
    case 'repeat_line': {
        const ps=await import('./src/player/service.ts');
        const st=(await import('./src/player/store.ts')).getState();
        if (st.repeat.mode === "line") { ps.setRepeat("off"); break; }
        const pos = st.positionMs;
        for (const l of S.lines) {
            if (pos >= l.startMs && pos < l.endMs) {
                ps.setRepeat("line", l.id, { startMs: l.startMs, endMs: l.endMs });
                break;
            }
        }
        break;
    }
    case 'cycle_repeat': {
      const mode = await activePlaybackMode();
      if (mode === 'cd') {
        const { cycleCdRepeat } = await import('./src/player/cd-actions.ts');
        cycleCdRepeat();
        break;
      }
      if (mode !== 'music') break;
      const ps=await import('./src/player/service.ts');
      const st=(await import('./src/player/store.ts')).getState();
      if (st.repeat.mode === "off") ps.setRepeat("song");
      else if (st.repeat.mode === "song") ps.setRepeat("playlist");
      else ps.setRepeat("off");
      break;
    }
    case 'repeat_song': {
      const mode = await activePlaybackMode();
      if (mode === 'cd') {
        const { cycleCdRepeat } = await import('./src/player/cd-actions.ts');
        cycleCdRepeat();
        break;
      }
      if (mode !== 'music') break;
      const ps=await import('./src/player/service.ts');
      const st=(await import('./src/player/store.ts')).getState();
      const inEditor = (window.location.hash || "").startsWith("#/editor");
      if (inEditor) {
        ps.setRepeat(st.repeat.mode === "song" ? "off" : "song");
      } else {
        if (st.repeat.mode === "off") ps.setRepeat("song");
        else if (st.repeat.mode === "song") ps.setRepeat("playlist");
        else ps.setRepeat("off");
      }
      break;
    }
    case 'add_line': { const tl=await import('./timeline.js'); tl.insertBlankLine(S.lines.length); break; }
    case 'delete_selected': $('btn-delete-selected').click(); break;

    // Navigation
    case 'prev_line': jumpLines(-1); break;
    case 'next_line': jumpLines(1); break;
    case 'first_line': jumpLines(-S.lines.length); break;
    case 'last_line': jumpLines(S.lines.length); break;
    case 'page_up': jumpLines(-5); break;
    case 'page_down': jumpLines(5); break;

    // Seeking
    case 'seek_back': {
      const mode = await activePlaybackMode();
      const ms = config.get('seek_time_back', 2) * 1000;
      if (mode === 'radio') { const rb = await import('./src/ui/radio-browser.ts'); rb.seekRadioRelative(-ms); }
      else if (mode === 'cd') {
        const { getCdState } = await import('./src/player/cd-store.ts');
        const { seekCd } = await import('./src/player/cd-actions.ts');
        seekCd(Math.max(0, getCdState().positionMs - ms));
      }
      else if (mode === 'audiobook') {
        const { getChapterPosition } = await import('./src/player/audiobook-queue.ts');
        const { pos } = getChapterPosition();
        const ab = await import('./src/player/audiobook-queue-actions.ts');
        ab.seekChapter(Math.max(0, pos - ms));
      } else {
        const ps = await import('./src/player/service.ts');
        const st = (await import('./src/player/store.ts')).getState();
        ps.seek(Math.max(0, st.positionMs - ms));
      }
      break;
    }
    case 'seek_forward': {
      const mode = await activePlaybackMode();
      const ms = config.get('seek_time_forward', 2) * 1000;
      if (mode === 'radio') { const rb = await import('./src/ui/radio-browser.ts'); rb.seekRadioRelative(ms); }
      else if (mode === 'cd') {
        const { getCdState } = await import('./src/player/cd-store.ts');
        const { seekCd } = await import('./src/player/cd-actions.ts');
        const st = getCdState();
        if (st.durationMs <= 0) break;
        seekCd(Math.min(st.durationMs, st.positionMs + ms));
      }
      else if (mode === 'audiobook') {
        const { getChapterPosition } = await import('./src/player/audiobook-queue.ts');
        const { pos, dur } = getChapterPosition();
        if (dur <= 0) break;
        const ab = await import('./src/player/audiobook-queue-actions.ts');
        ab.seekChapter(Math.min(dur, pos + ms));
      } else {
        const ps = await import('./src/player/service.ts');
        const st = (await import('./src/player/store.ts')).getState();
        const dur = st.track?.durationMs || 0;
        ps.seek(Math.min(dur, st.positionMs + ms));
      }
      break;
    }

    // Nudge
    case 'nudge_back': { const amt = config.get('nudge_sync_toolbar', true) ? (parseInt($('nudge-amount').value) || 100) : (config.get('nudge_amount', 100)); nudgeTime(-amt); break; }
    case 'nudge_forward': { const amt = config.get('nudge_sync_toolbar', true) ? (parseInt($('nudge-amount').value) || 100) : (config.get('nudge_amount', 100)); nudgeTime(amt); break; }

    // History
    case 'undo': undo(); break;
    case 'redo': redo(); break;

    // Volume
    case 'volume_up': {
      const mode = await activePlaybackMode();
      if (mode === 'cd') {
        const { getCdState } = await import('./src/player/cd-store.ts');
        const { setCdVolume } = await import('./src/player/cd-actions.ts');
        setCdVolume(Math.min(1, getCdState().volume + 0.05));
      } else if (mode === 'audiobook') {
        const st = (await import('./src/player/audiobook-queue.ts')).getAudiobookState();
        const ab = await import('./src/player/audiobook-queue-actions.ts');
        ab.setAudiobookVolume(Math.min(1, (st.volume || 0.5) + 0.05));
      } else {
        const ps=await import('./src/player/service.ts');
        const st=(await import('./src/player/store.ts')).getState();
        ps.setVolume(Math.min(1, st.volume + 0.05));
      }
      break;
    }
    case 'volume_down': {
      const mode = await activePlaybackMode();
      if (mode === 'cd') {
        const { getCdState } = await import('./src/player/cd-store.ts');
        const { setCdVolume } = await import('./src/player/cd-actions.ts');
        setCdVolume(Math.max(0, getCdState().volume - 0.05));
      } else if (mode === 'audiobook') {
        const st = (await import('./src/player/audiobook-queue.ts')).getAudiobookState();
        const ab = await import('./src/player/audiobook-queue-actions.ts');
        ab.setAudiobookVolume(Math.max(0, (st.volume || 0.5) - 0.05));
      } else {
        const ps=await import('./src/player/service.ts');
        const st=(await import('./src/player/store.ts')).getState();
        ps.setVolume(Math.max(0, st.volume - 0.05));
      }
      break;
    }
  }
});

$('btn-nudge-back').onclick = () => {
    const amt = parseInt($('nudge-amount').value) || 100;
    nudgeTime(-amt);
};
$('btn-nudge-forward').onclick = () => {
    const amt = parseInt($('nudge-amount').value) || 100;
    nudgeTime(amt);
};


export async function nudgeTime(ms) {
    if (!S.lines.length) return;
    
    // Check if there are any selected lines
    const selectedIds = new Set();
    document.querySelectorAll('.line-checkbox:checked').forEach(cb => {
        const id = Number(cb.closest('.timeline-track').id.replace('tc-', ''));
        selectedIds.add(id);
    });

    const targetLines = selectedIds.size > 0 
        ? S.lines.filter(l => selectedIds.has(l.id)) 
        : S.lines;

    targetLines.forEach(l => { 
        l.startMs = Math.max(0, l.startMs + ms); 
        l.endMs = Math.max(0, l.endMs + ms); 
        if (l.words) l.words.forEach(w => { 
            w.startMs = Math.max(0, w.startMs + ms); 
            w.endMs = Math.max(0, w.endMs + ms); 
        }); 
    });
    
    pushHistory(); 
    const {renderTimeline}=await import('./script.js');renderTimeline();
}

// ── Auto-Time Button Handlers ──
$('btn-auto-time').onclick = async () => { const {showAutoTimeModal}=await import('./auto-time.js');showAutoTimeModal(); };
$('auto-time-start').onclick = () => window.startAutoTime();
$('auto-time-cancel').onclick = async () => {
    console.log('[DBG JS] auto-time-cancel clicked  whisperRunning=' + S.whisperRunning + '  _autoTimeProcessing=' + window._autoTimeProcessing);
    S.whisperRunning = false;
    window._autoTimeProcessing = false;
    $('auto-time-start').disabled = false;
    console.log('[DBG JS] flags cleared, calling bridge.cancel()...');
    if (bridge.isReady()) {
        bridge.cancel();
    }
    console.log('[DBG JS] bridge.cancel() returned, hiding modal');
    const {hideAutoTimeModal}=await import('./auto-time.js');hideAutoTimeModal();
};
$('auto-time-close-top').onclick = async () => { const {hideAutoTimeModal}=await import('./auto-time.js');hideAutoTimeModal(); };
$('auto-time-discard').onclick = async () => { const {hideAutoTimeModal}=await import('./auto-time.js');hideAutoTimeModal(); };
$('auto-time-abort').onclick = async () => {
    console.log('[DBG JS] auto-time-abort clicked  whisperRunning=' + S.whisperRunning + '  _autoTimeProcessing=' + window._autoTimeProcessing);
    S.whisperRunning = false;
    window._autoTimeProcessing = false;
    $('auto-time-start').disabled = false;
    var autoTimeStatus = $('auto-time-processing-status');
    if (autoTimeStatus) autoTimeStatus.style.display = 'none';
    $('auto-time-modal').style.display = 'flex';
    console.log('[DBG JS] flags cleared, calling bridge.cancel()...');
    if (bridge.isReady()) {
        bridge.cancel();
    }
    if (S.whisperAbortController) S.whisperAbortController.abort();
    console.log('[DBG JS] bridge.cancel() returned, hiding modal');
    const {hideAutoTimeModal}=await import('./auto-time.js');hideAutoTimeModal();
};
$('auto-time-replace').onclick = async () => {
    if (config.get('aria_no_replace_warning', false)) {
        const {applyWhisperReplace}=await import('./auto-time.js');applyWhisperReplace();
        return;
    }
    $('replace-warning-modal').style.display = 'flex';
};
$('replace-warning-cancel').onclick = () => { $('replace-warning-modal').style.display = 'none'; };
$('replace-warning-confirm').onclick = async () => {
    if ($('replace-warning-dont-show').checked) {
        config.set('aria_no_replace_warning', true);
    }
    $('replace-warning-modal').style.display = 'none';
    const {applyWhisperReplace}=await import('./auto-time.js');applyWhisperReplace();
};
$('auto-time-align').onclick = async () => { const {applyWhisperAlign}=await import('./auto-time.js');applyWhisperAlign(); };

// ── Selection Logic ──
$('check-all-lines').onclick = () => {
    const cbs = document.querySelectorAll('.line-checkbox');
    const checkedCount = document.querySelectorAll('.line-checkbox:checked').length;
    const nextState = checkedCount === 0;
    cbs.forEach(cb => cb.checked = nextState);
    updateSelectionCount();
};
