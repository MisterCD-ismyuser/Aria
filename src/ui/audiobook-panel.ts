// ── Audiobook Panel - right panel chapter list with fade transitions ──

import * as bridge from '../../bridge.js';
import { escHtml, formatDuration } from './shared.js';
import { applyScrollbar } from './scrollbar.js';
import {
    getAudiobookState,
    subscribeAudiobook,
    getCurrentChapter,
    type AudiobookPlayerState,
} from '../player/audiobook-queue.ts';
import { playChapter, togglePlayPause } from '../player/audiobook-queue-actions.ts';

let _mounted = false;

export function mountAudiobookPanel(): void {
    if (_mounted) return;
    _mounted = true;

    subscribeAudiobook((state) => {
        if (state.mode === 'playing') {
            showPanel(state);
        } else {
            hidePanel();
        }
    });
}

function showPanel(state: AudiobookPlayerState): void {
    const panel = document.getElementById('audiobook-panel');
    if (!panel) return;

    // Fade in audiobook panel (covers the music list - no need to hide it)
    panel.style.display = 'flex';
    requestAnimationFrame(() => {
        panel.style.transition = 'opacity 0.3s ease';
        panel.style.opacity = '1';
    });

    // Render content
    renderPanel(state);
}

function hidePanel(): void {
    const panel = document.getElementById('audiobook-panel');
    if (!panel) return;

    // Fade out audiobook panel, revealing the untouched music list underneath
    panel.style.transition = 'opacity 0.3s ease';
    panel.style.opacity = '0';
    setTimeout(() => { panel.style.display = 'none'; }, 300);
}

function renderPanel(state: AudiobookPlayerState): void {
    const bookInfo = document.getElementById('ab-panel-book');
    const chapterList = document.getElementById('ab-chapter-list');
    const footer = document.getElementById('ab-panel-footer');
    if (!bookInfo || !chapterList || !footer) return;

    // Book info
    bookInfo.textContent = `${state.bookAuthor || 'Unknown Author'} - ${state.bookTitle}`;

    // Chapter list
    chapterList.innerHTML = '';
    for (let i = 0; i < state.chapters.length; i++) {
        const ch = state.chapters[i];
        const isCurrent = i === state.currentChapterIndex;
        const row = document.createElement('div');
        row.className = 'ab-chapter-row';
        row.style.cssText = `
            padding: 10px 20px; cursor: pointer; transition: background 0.15s;
            border-left: 3px solid ${isCurrent ? 'var(--accent)' : 'transparent'};
            background: ${isCurrent ? 'var(--bg-panel-hover)' : 'transparent'};
        `;

        const dur = ch.duration_ms ? formatDuration(ch.duration_ms) : '';

        row.innerHTML = `
            <div style="display:flex; align-items:center; gap:10px;">
                <span style="width:24px; font-size: calc(12px + var(--font-offset));
                    color:${isCurrent ? 'var(--accent)' : 'var(--text-muted)'};
                    text-align:center; flex-shrink:0; font-weight:${isCurrent ? '600' : '400'};">
                    ${isCurrent ? '<i class="fas fa-play" style="font-size:10px;"></i>' : ch.chapter_num}
                </span>
                <span style="flex:1; font-size: calc(13px + var(--font-offset));
                    color:${isCurrent ? 'var(--text-main)' : 'var(--text-main)'};
                    white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
                    font-weight:${isCurrent ? '600' : '400'};">
                    ${escHtml(ch.title)}
                </span>
                <span style="font-size: calc(11px + var(--font-offset)); color:var(--text-muted); flex-shrink:0;">
                    ${dur}
                </span>
            </div>
        `;

        row.addEventListener('mouseenter', () => {
            if (!isCurrent) row.style.background = 'var(--bg-panel-hover)';
        });
        row.addEventListener('mouseleave', () => {
            if (!isCurrent) row.style.background = 'transparent';
        });
        row.addEventListener('click', () => playChapter(i));

        chapterList.appendChild(row);
    }

    applyScrollbar(chapterList, null, 0, 'aria-scrollbar-main');

    // Footer - show current chapter info
    const current = getCurrentChapter();
    if (current) {
        footer.textContent = `Now playing: ${current.title}`;
    } else {
        footer.textContent = '';
    }
}
