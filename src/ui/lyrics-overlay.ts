// ── Lyrics Panel (Absolute Overlay) ──
//
// The lyrics panel is an absolute-positioned overlay that floats over the
// right panel queue list. Its top is free (user drags to set), its bottom
// is anchored to the upcoming songs count footer. Not in the layout flow.
//
// Two locations: "right" (floats over right panel) and "bottom" (floats
// above the global player bar).
//
// In editor mode, the panel fills the right panel and the queue is hidden.

import { S } from '../../state.js';
import { localUrl } from './shared.js';
import { getState as getPlayerState, subscribe as subscribePlayer } from '../player/store.js';
import { subscribeAudiobook, getAudiobookState } from '../player/audiobook-queue.ts';
import { subscribeCd, getCdState } from '../player/cd-store.js';
import * as config from '../../config.js';
import {
    listLyricsFiles,
    getLyrics as bridgeGetLyrics,
    saveLyrics as bridgeSaveLyrics,
    getLyricsTranslation as bridgeGetLyricsTranslation,
    findTranslationForAudio as bridgeFindTranslationForAudio,
    getLyricsTranslationVisible as bridgeGetLyricsTranslationVisible,
    setLyricsTranslationVisible as bridgeSetLyricsTranslationVisible,
    getLastSource as bridgeGetLastSource,
    setLastSource as bridgeSetLastSource,
    clearLyricsCache as bridgeClearLyricsCache,
    isReady as bridgeIsReady,
} from '../../bridge.js';
import { parseContent, lineMainStartMs, joinWordTokens, fetchTextOrGzip } from '../../parser.js';
import { closeOnOutsideClick } from './modal-helpers.js';


type Location = 'right' | 'bottom';
let _font = config.get('lyrics_font', 'system') as string;
let _location: Location = 'right';

function buildFontStack(font: string): string {
    return font === 'system'
        ? "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
        : `'${font.replace(/-/g, ' ')}', sans-serif`;
}
let _visible = false;
let _isEditor = false;
let _panelTop = 200; // top position in px from top of #now-playing-panel
let _panelHeight = 250; // height in px for bottom mode
let _panelEl: HTMLElement | null = null;
let _bodyEl: HTMLElement | null = null;
let _lastSongKey = '';
// The song key the CURRENT _lyricsSources actually belong to. Updated only
// AFTER a load completes (unlike _lastSongKey, which tracks the player's
// current track synchronously). getPanelLyricsContent uses this so it can't
// hand the router one song's content while a load for another is in flight.
let _sourcesSongKey = '';
let _currentLineIdx = -1;
let _currentLineActive = false;
let _currentWordIdx = -1;
let _unsubscribePlayer: (() => void) | null = null;
let _unsubscribeAudiobook: (() => void) | null = null;
let _unsubscribeCd: (() => void) | null = null;
let _cdLyricsMode = false;
let _cdLyricsPos = 0;
let _cdLyricsDur = 0;
let _cdLyricsTrackKey = '';
let _cdLyricsTrack: any = null;
let _lyricsSource: 'editor' | 'sidecar' | 'online' | 'none' = 'none';
let _lyricsLines: any[] = [];
let _lyricsFormat = 'lrc';
let _lyricsLoadToken = 0;
let _lyricsLoading = false;
// Multiple lyrics sources available for the current track (sidecar files, DB
// cache, online). Used to auto-pick the best and to render the source dropdown.
interface LyricsSource { key: string; label: string; format: string; lines: any[]; timed: boolean; content: string; }
let _lyricsSources: LyricsSource[] = [];
let _activeSourceKey = '';
let _sourceMenuEl: HTMLElement | null = null;
let _translationLines: string[] | null = null;
let _translationEnabled = false;
let _translationKey = '';
let _queueCountObserver: ResizeObserver | null = null;
let _scrollResizeObserver: ResizeObserver | null = null;
let _scrollbarHandle: { destroy: () => void } | null = null;
let _isCustomMode = false;
let _preCustomVisible: boolean | null = null;
let _isVisualizer = false;
let _vizOverlayEl: HTMLElement | null = null;
let _returnBtnHideTimeout: ReturnType<typeof setTimeout> | null = null;
let _vizFontOffset = 0;
let _lastVizLineIdx = -1;
let _savedLocation: Location | null = null;
let _wordFill = false;

function currentPositionMs(): number {
  return _cdLyricsMode ? _cdLyricsPos : (getPlayerState().positionMs || 0);
}

function currentDurationMs(): number {
  return _cdLyricsMode ? _cdLyricsDur : (getPlayerState().track?.durationMs || 0);
}

// Word motion effects: Pop (scale pulse) and Bump (vertical speed-bump) are
// started shortly before each word's start and fire once per word. Cleared on
// seek-back and on lyrics reload.
const POP_LEAD_MS = 90;
// Bump peaks at 50% of its 0.295s animation, so start it ~148ms early to put
// the top of the wave on the word's timing. Keep in sync with styles.css.
const BUMP_LEAD_MS = 148;
let _popFired = new Set<string>();
let _lastPopLive = -1;

// Word Pop settings (config): 'pop' | 'instant' | 'none' per word type, plus
// whether bg lyrics are dimmed/shrunk when idle.
let _wordPopMain = 'instant';
let _wordPopBg = 'instant';
let _bgDimShrink = true;
let _wordPopEnabled = false;   // main words play Pop/Bump
let _bgPopLikeMain = false;    // bg words play Pop or Bump

// ── Lyrics scroll modes (Instant / Slide / Constant) ──
let _scrollMode: 'instant' | 'slide' | 'constant' = 'instant';
const SLIDE_DUR_MS = 300;
let _panelSlide: { from: number; to: number; startWall: number; dur: number } | null = null;
let _vizSlide: { from: number; to: number; startWall: number; dur: number } | null = null;
let _vizOffset = 0;
let _lastVizCenter = NaN;
let _constT0 = 0;
let _constT1 = 0;
let _constPanel: { first: number; last: number } | null = null;
let _constViz: { first: number; last: number } | null = null;

function syncLyricsScrollMode(): void {
  const m = config.get('lyrics_scroll_mode', 'instant') as string;
  _scrollMode = (m === 'slide' || m === 'constant') ? m : 'instant';
  computeConstantScroll();
  syncFillLoop();
}

/** scrollTop that centers `lineEl` in the panel's scroll container. */
function panelCenterScrollTop(lineEl: HTMLElement): number {
  const body = _bodyEl;
  if (!body) return 0;
  const lr = lineEl.getBoundingClientRect();
  const br = body.getBoundingClientRect();
  return body.scrollTop + (lr.top - br.top) - (body.clientHeight / 2) + (lr.height / 2);
}

/** translateY offset that centers `lineEl` in the viz overlay. */
function vizCenterOffset(lineEl: HTMLElement): number {
  const container = _vizOverlayEl?.querySelector<HTMLElement>('.viz-scroll-container');
  if (!container) return _vizOffset;
  return (container.clientHeight / 2) - (lineEl.offsetTop + lineEl.offsetHeight / 2);
}

/** Reset the constant-scroll time bounds / surface centers. */
function computeConstantScroll(): void {
  _constPanel = null;
  _constViz = null;
  if (_scrollMode !== 'constant') { _constT0 = 0; _constT1 = 0; return; }
  const lines = getActiveLines();
  if (lines.length < 2) { _constT0 = 0; _constT1 = 0; return; }
  _constT0 = lines[0].startMs || 0;
  _constT1 = lines[lines.length - 1].endMs || (lines[lines.length - 1].startMs || 0);
  if (_constT1 <= _constT0) _constT1 = 0;
}

/** Invalidate the cached first/last line centers (layout changed - font size,
 *  container resize, etc.) so they're recomputed from the current layout. */
function resetConstantScroll(): void {
  _constPanel = null;
  _constViz = null;
}

/** Constant mode: scroll offset is a pure function of the playback position. */
function applyConstantScroll(pos: number): void {
  if (_constT1 <= _constT0) return;
  // Lazily (re)compute per-surface centers once that surface is visible.
  if (_bodyEl && _bodyEl.offsetParent !== null && !_constPanel) {
    const els = _bodyEl.querySelectorAll<HTMLElement>('.lyrics-line');
    if (els.length >= 2) _constPanel = { first: panelCenterScrollTop(els[0]), last: panelCenterScrollTop(els[els.length - 1]) };
  }
  if (_vizOverlayEl && _vizOverlayEl.offsetParent !== null && !_constViz) {
    const els = _vizOverlayEl.querySelectorAll<HTMLElement>('.viz-line');
    if (els.length >= 2) _constViz = { first: vizCenterOffset(els[0]), last: vizCenterOffset(els[els.length - 1]) };
  }
  const f = Math.min(1, Math.max(0, (pos - _constT0) / (_constT1 - _constT0)));
  if (_constPanel && _bodyEl) _bodyEl.scrollTop = _constPanel.first + (_constPanel.last - _constPanel.first) * f;
  if (_constViz && _vizOverlayEl) {
    const body = _vizOverlayEl.querySelector<HTMLElement>('.viz-lyrics-body');
    if (body) {
      _vizOffset = _constViz.first + (_constViz.last - _constViz.first) * f;
      body.style.transform = `translateY(${_vizOffset}px)`;
    }
  }
}

function startPanelSlide(to: number): void {
  if (!_bodyEl) return;
  _panelSlide = { from: _bodyEl.scrollTop, to, startWall: performance.now(), dur: SLIDE_DUR_MS };
}

function startVizSlide(to: number): void {
  _vizSlide = { from: _vizOffset, to, startWall: performance.now(), dur: SLIDE_DUR_MS };
}

/** Drive in-flight slide animations (eased, one per surface). */
function applyScrollAnimations(now: number): void {
  if (_panelSlide) {
    const t = Math.min(1, (now - _panelSlide.startWall) / _panelSlide.dur);
    const e = 1 - Math.pow(1 - t, 3);
    if (_bodyEl) _bodyEl.scrollTop = _panelSlide.from + (_panelSlide.to - _panelSlide.from) * e;
    if (t >= 1) _panelSlide = null;
  }
  if (_vizSlide) {
    const t = Math.min(1, (now - _vizSlide.startWall) / _vizSlide.dur);
    const e = 1 - Math.pow(1 - t, 3);
    const body = _vizOverlayEl?.querySelector<HTMLElement>('.viz-lyrics-body');
    if (body) {
      _vizOffset = _vizSlide.from + (_vizSlide.to - _vizSlide.from) * e;
      body.style.transform = `translateY(${_vizOffset}px)`;
    }
    if (t >= 1) _vizSlide = null;
  }
}

function syncWordPopSettings(): void {
  _wordPopMain = config.get('word_pop_main', 'instant') as string;
  _wordPopBg = config.get('word_pop_bg', 'instant') as string;
  _bgDimShrink = config.get('bg_dim_shrink', true) as boolean;
  _wordPopEnabled = _wordPopMain === 'pop' || _wordPopMain === 'bump';
  _bgPopLikeMain = _wordPopBg === 'pop' || _wordPopBg === 'bump';

  // Main words: grow instantly to 1.03 and stay while highlighted, or drop
  // the bold emphasis entirely when set to none.
  document.body.classList.toggle('main-grow-instant', _wordPopMain === 'instant');
  document.body.classList.toggle('main-pop-none', _wordPopMain === 'none');

  // Bg words: parameterize the idle/active look + grow duration.
  const root = document.documentElement;
  const idleScale = _bgDimShrink ? '0.85' : '1';
  const idleOpacity = _bgDimShrink ? '0.6' : '1';
  let activeScale = '1';
  if (_wordPopBg === 'none') activeScale = 'var(--bg-idle-scale)';
  else if (_bgDimShrink) activeScale = '1';
  else activeScale = _wordPopBg === 'instant' ? '1.03' : '1';
  const growDur = (_wordPopBg === 'pop' && _bgDimShrink) ? '0.15s' : '0s';
  root.style.setProperty('--bg-idle-scale', idleScale);
  root.style.setProperty('--bg-idle-opacity', idleOpacity);
  root.style.setProperty('--bg-active-scale', activeScale);
  root.style.setProperty('--bg-grow-duration', growDur);

  // Clear lingering motion classes and re-seed so words fire from here on.
  _bodyEl?.querySelectorAll<HTMLElement>('.lyrics-word-pop, .lyrics-word-bump')
    .forEach((el) => el.classList.remove('lyrics-word-pop', 'lyrics-word-bump'));
  _vizOverlayEl?.querySelectorAll<HTMLElement>('.viz-word-pop, .viz-word-bump')
    .forEach((el) => el.classList.remove('viz-word-pop', 'viz-word-bump'));
  _popFired.clear();
  resetPopFired(_livePosMs);
}

function fireWordPops(live: number): void {
  if (!_wordPopEnabled && !_bgPopLikeMain) return;
  const lines = getActiveLines();
  if (!lines.length) return;
  const scopes: Array<{ scope: HTMLElement | null; lineSel: string; wordCls: string; popCls: string; bumpCls: string }> = [
    { scope: _bodyEl, lineSel: '.lyrics-line', wordCls: 'lyrics-word', popCls: 'lyrics-word-pop', bumpCls: 'lyrics-word-bump' },
    { scope: _vizOverlayEl, lineSel: '.viz-line', wordCls: 'viz-word', popCls: 'viz-word-pop', bumpCls: 'viz-word-bump' },
  ];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const words = line.words || [];
    if (!words.length) continue;
    for (let wi = 0; wi < words.length; wi++) {
      const w = words[wi];
      // Main words pop only when main pop is enabled; bg words only when they
      // behave like main (bg pop + dim/shrink off).
      const isBg = w.role === 'x-bg';
      if (isBg ? !_bgPopLikeMain : !_wordPopEnabled) continue;
      const mode = isBg ? _wordPopBg : _wordPopMain;
      if (mode !== 'pop' && mode !== 'bump') continue;
      const start = w.startMs || 0;
      const lead = mode === 'bump' ? BUMP_LEAD_MS : POP_LEAD_MS;
      if (live < start - lead) continue;
      const key = i + ':' + wi;
      if (_popFired.has(key)) continue;
      _popFired.add(key);
      // Apply to BOTH the panel and the viz overlay with a single dedup.
      for (const s of scopes) {
        if (!s.scope) continue;
        const lineEl = s.scope.querySelectorAll<HTMLElement>(s.lineSel)[i];
        if (!lineEl) continue;
        const spans = lineEl.querySelectorAll<HTMLElement>('.' + s.wordCls);
        const span = spans[wi];
        const cls = mode === 'bump' ? s.bumpCls : s.popCls;
        if (span && !span.classList.contains(cls)) span.classList.add(cls);
      }
    }
  }
}

// After a lyrics (re)load or a mid-song resume, mark words whose pop window
// has clearly passed as "fired" so they don't all pop at once; the current
// word and anything in its pre-window still fire normally.
function resetPopFired(live: number): void {
  _popFired.clear();
  const lines = getActiveLines();
  for (let i = 0; i < lines.length; i++) {
    const words = lines[i]?.words || [];
    for (let wi = 0; wi < words.length; wi++) {
      const w = words[wi];
      const isBg = w.role === 'x-bg';
      if (isBg ? !_bgPopLikeMain : !_wordPopEnabled) continue;
      const mode = isBg ? _wordPopBg : _wordPopMain;
      if (mode !== 'pop' && mode !== 'bump') continue;
      const lead = mode === 'bump' ? BUMP_LEAD_MS : POP_LEAD_MS;
      if ((w.startMs || 0) < live - lead) _popFired.add(i + ':' + wi);
    }
  }
}

// ── 60fps fill animation ──
// Playback position only ticks from the backend every ~50ms. To fill words
// smoothly we keep a wall-clock-anchored live position and drive the fill
// progress from a requestAnimationFrame loop.
let _livePosMs = 0;
let _lastTickWall = 0;
let _isPlaying = false;
let _fillRafId = 0;



function syncWordFillStyle(): void {
  _wordFill = (config.get('word_highlight_style', 'solid') as string) === 'fill';
}

let _emojiMono = false;

// Rough emoji ranges (pictographs, dingbats, symbols, flags, ZWJ sequences).
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{1F1E6}-\u{1F1FF}\u{200D}\u{2190}-\u{21FF}\u{2B05}-\u{2B07}\u{1F3FB}-\u{1F3FF}]/u;

function hasEmoji(text: string): boolean {
  return EMOJI_RE.test(text || '');
}

function syncEmojiMono(): void {
  _emojiMono = (config.get('lyrics_monochrome_emoji', false) as boolean) === true;
  document.body.classList.toggle('lyrics-emoji-mono', _emojiMono);
}

function clearWordFill(scope: HTMLElement): void {
  scope.querySelectorAll<HTMLElement>('.lyrics-word-fill, .lyrics-word-bg-fill, .viz-word-fill, .viz-word-bg-fill').forEach((el) => {
    el.classList.remove('lyrics-word-fill', 'lyrics-word-bg-fill', 'viz-word-fill', 'viz-word-bg-fill');
    el.style.backgroundPosition = '';
  });
}

function applyWordFillStyle(span: HTMLElement, isBg: boolean, startMs: number, endMs: number, cssBase: string): void {
  span.classList.remove('lyrics-word-active', 'lyrics-word-bg-active', 'viz-word-active', 'viz-word-bg-active');
  span.classList.add(isBg ? cssBase + '-bg-fill' : cssBase + '-fill');
  span.dataset.fillStart = String(startMs);
  span.dataset.fillEnd = String(endMs);
  const dur = endMs - startMs;
  const pct = dur > 0 ? Math.min(1, Math.max(0, (_livePosMs - startMs) / dur)) : 1;
  span.style.backgroundPosition = ((1 - pct) * 100) + '% 0';
}

/** End of a word's "own group": main words of a line reset when the last main
 *  word ends, background-vocal words reset when the last bg word ends (bg is
 *  treated as its own line). */
function roleGroupEndMs(line: any, isBg: boolean): number {
  const words = line.words || [];
  const g = words.filter((w: any) => isBg ? (w.role === 'x-bg') : (w.role !== 'x-bg'));
  if (g.length) return Math.max(...g.map((w: any) => w.endMs || 0));
  return line.endMs || 0;
}

function fillRafLoop(): void {
  _fillRafId = 0;
  if (!_isPlaying || !_visible) return;
  const now = performance.now();
  let live = _livePosMs + (now - _lastTickWall);
  const dur = currentDurationMs();
  if (dur > 0) live = Math.min(live, dur);

  // Seek-back detection: clear fired pops so words re-fire on re-entry, and
  // re-seed words still behind the new position (no burst for already-sung
  // words).
  if (_lastPopLive >= 0 && live < _lastPopLive - 500) {
    _bodyEl?.querySelectorAll<HTMLElement>('.lyrics-word-pop, .lyrics-word-bump')
      .forEach((el) => el.classList.remove('lyrics-word-pop', 'lyrics-word-bump'));
    _vizOverlayEl?.querySelectorAll<HTMLElement>('.viz-word-pop, .viz-word-bump')
      .forEach((el) => el.classList.remove('viz-word-pop', 'viz-word-bump'));
    resetPopFired(live);
  }
  _lastPopLive = live;

  // Lyrics scroll: constant mode is a pure function of position; slides ease.
  if (_scrollMode === 'constant') applyConstantScroll(live);
  applyScrollAnimations(now);

  // Fire pops half an animation before each main word's start so the peak
  // (largest size) lands exactly on the word's timing.
  fireWordPops(live);

  if (_wordFill) {
    const scopes: (HTMLElement | null)[] = [_bodyEl, _vizOverlayEl];
    for (const scope of scopes) {
      if (!scope) continue;
      scope.querySelectorAll<HTMLElement>('.lyrics-word-fill, .lyrics-word-bg-fill, .viz-word-fill, .viz-word-bg-fill').forEach((span) => {
        const s = Number(span.dataset.fillStart);
        const e = Number(span.dataset.fillEnd);
        if (!isFinite(s) || !isFinite(e) || e <= s) { span.style.backgroundPosition = '0% 0'; return; }
        const f = Math.min(1, Math.max(0, (live - s) / (e - s)));
        span.style.backgroundPosition = ((1 - f) * 100) + '% 0';
      });
    }
  }

  _fillRafId = requestAnimationFrame(fillRafLoop);
}

function startFillLoop(): void {
  if (_fillRafId || !_isPlaying || !_visible) return;
  // Seed "already past" words when the loop (re)starts mid-song, so they
  // don't all pop at once; the current/upcoming word still fires.
  resetPopFired(_livePosMs);
  _fillRafId = requestAnimationFrame(fillRafLoop);
}

function stopFillLoop(): void {
  if (_fillRafId) { cancelAnimationFrame(_fillRafId); _fillRafId = 0; }
}

function syncFillLoop(): void {
  const popActive = _wordPopEnabled || _bgPopLikeMain;
  const scrollActive = _scrollMode === 'slide' || _scrollMode === 'constant';
  if (_isPlaying && _visible && (_wordFill || popActive || scrollActive)) startFillLoop();
  else stopFillLoop();
}

// ── Public API ────────────────────────────────────────────────────────

export function mountLyricsOverlay(): void {
  _location = config.get('lyrics_panel_location', 'right') as Location;
  _font = config.get('lyrics_font', 'system') as string;
  _visible = config.get('lyrics_visible', false);
  _panelTop = config.get('lyrics_panel_top', -1) as number;
  syncWordFillStyle();
  syncEmojiMono();
  syncWordPopSettings();
  syncLyricsScrollMode();
  const initPlayer = getPlayerState();
  _livePosMs = initPlayer.positionMs || 0;
  _lastTickWall = performance.now();
  _isPlaying = !!initPlayer.isPlaying;
  applyFont(_font);
  _unsubscribePlayer = subscribePlayer(onPlayerStateChange);
  _unsubscribeAudiobook = subscribeAudiobook(onAudiobookStateChange);
  _unsubscribeCd = subscribeCd(onCdStateChange);
  document.addEventListener('lyrics-data-changed', onLyricsDataChanged);
  document.addEventListener('lyrics-reload', onLyricsReload);
  document.addEventListener('word-highlight-style-changed', () => {
    syncWordFillStyle();
    syncFillLoop();
    applyHighlight(currentPositionMs());
    rerenderVizOverlay();
  });
  document.addEventListener('lyrics-emoji-mono-changed', () => {
    syncEmojiMono();
    applyHighlight(currentPositionMs());
    rerenderVizOverlay();
  });
  document.addEventListener('word-pop-settings-changed', () => {
    syncWordPopSettings();
    syncFillLoop();
    applyHighlight(currentPositionMs());
    rerenderVizOverlay();
  });
  document.addEventListener('bg-styling-changed', onBgStylingChanged);
  document.addEventListener('lyrics-scroll-changed', () => {
    syncLyricsScrollMode();
    syncFillLoop();
    applyHighlight(currentPositionMs());
    rerenderVizOverlay();
  });
  ensurePanel();
  // Recompute constant-scroll line centers when a surface resizes (window,
  // panel drag, sidebar changes). Font/size changes are handled separately
  // in applyFont/applyVizFontSize.
  _scrollResizeObserver?.disconnect();
  _scrollResizeObserver = new ResizeObserver(() => resetConstantScroll());
  if (_bodyEl) _scrollResizeObserver.observe(_bodyEl);
  const vizContainer = document.querySelector('.viz-scroll-container');
  if (vizContainer) _scrollResizeObserver.observe(vizContainer);
  applyVisibility();
  // Load lyrics for the currently playing track (if any)
  const initialTrack = getPlayerState().track;
  if (initialTrack) {
    loadLyricsForCurrentTrack(initialTrack);
  }

  // Config loads asynchronously via the bridge. Re-read saved settings
  // once the bridge is ready to override the fallback defaults above.
  const reloadFromConfig = () => {
    _location = config.get('lyrics_panel_location', 'right') as Location;
    // Sync the location arrow button
    const locBtn = _panelEl?.querySelector<HTMLElement>('.lyrics-panel-location-btn');
    if (locBtn) updateLocationArrow(locBtn);
    _font = config.get('lyrics_font', 'system') as string;
    _visible = config.get('lyrics_visible', false);
    _panelTop = config.get('lyrics_panel_top', -1) as number;
    _panelHeight = config.get('lyrics_panel_height', 250) as number;
    _translationEnabled = config.get('lyrics_translation_visible', false) as boolean;
    _wordFill = (config.get('word_highlight_style', 'solid') as string) === 'fill';
    syncEmojiMono();
    syncWordPopSettings();
    syncLyricsScrollMode();
    updateTranslateBtn();
    applyFont(_font);
    _vizFontOffset = config.get('viz_font_size_offset', 0) as number;
    const slider = document.getElementById('viz-font-size-slider') as HTMLInputElement | null;
    if (slider) slider.value = String(_vizFontOffset);
    applyVisibility();
    if (_visible && _panelEl) {
      if (_location === 'right') {
        movePanelToRight();
        applyRightPanelPosition();
      } else {
        movePanelToBottom();
      }
    } else {
    }
  };
  if (config.isLoaded()) {
    reloadFromConfig();
  } else {
    document.addEventListener('bridge-ready', reloadFromConfig, { once: true });
  }

  // Return button: click to move lyrics back to right panel
  initReturnBtn();

  // Font button: click to open font picker
  initFontBtn();

  // Show buttons on mouse move when viz overlay is active
  document.addEventListener('mousemove', () => {
    if (_isVisualizer && _location === 'bottom') {
      showReturnBtn();
      showFontBtn();
    }
  });

  // Restore original panel location on app close if auto-switched for visualizer
  window.addEventListener('beforeunload', () => {
    if (_savedLocation) {
      config.set('lyrics_panel_location', _savedLocation);
      config.save();
    }
  });
}

export function unmountLyricsOverlay(): void {
  if (_unsubscribePlayer) { _unsubscribePlayer(); _unsubscribePlayer = null; }
  if (_unsubscribeAudiobook) { _unsubscribeAudiobook(); _unsubscribeAudiobook = null; }
  if (_unsubscribeCd) { _unsubscribeCd(); _unsubscribeCd = null; }
  if (_queueCountObserver) { _queueCountObserver.disconnect(); _queueCountObserver = null; }
  if (_scrollResizeObserver) { _scrollResizeObserver.disconnect(); _scrollResizeObserver = null; }
  if (_scrollbarHandle) { _scrollbarHandle.destroy(); _scrollbarHandle = null; }
  document.removeEventListener('lyrics-data-changed', onLyricsDataChanged);
  document.removeEventListener('bg-styling-changed', onBgStylingChanged);
  removePanel();
}

export function onRouteChange(route: string): void {
  const wasEditor = _isEditor;
  _isEditor = route.startsWith('/editor');
  const isMetadata = route === '/metadata';
  const wasVisualizer = _isVisualizer;
  _isVisualizer = route.startsWith('/visualizer');
  if (wasEditor !== _isEditor) {
    document.body.classList.toggle('in-editor-mode', _isEditor);
  }
  if (_isEditor) {
    _location = 'right';
    hideVizOverlay();
    movePanelToRight();
    showPanel();
    applyEditorPosition();
  } else if (isMetadata) {
    hideVizOverlay();
    hidePanel(true);
  } else {
    _location = config.get('lyrics_panel_location', 'right') as Location;

    // Auto-switch: entering visualizer with right panel + setting enabled
    if (_isVisualizer && !wasVisualizer && _location === 'right' && _visible && config.get('auto_overlay_in_viz', true)) {
      _savedLocation = _location;
      _location = 'bottom';
      hidePanel(true);
      showVizOverlay();
      return;
    }

    // Auto-switch: leaving visualizer - restore original location
    if (!_isVisualizer && wasVisualizer && config.get('auto_overlay_in_viz', true)) {
      const restore = _savedLocation || 'right';
      _savedLocation = null;
      if (_visible) {
        // Can't rely on setLyricsLocation here - it early-returns when the
        // location already matches (line above reads it from config), leaving
        // the panel hidden. Explicitly restore the panel.
        _location = restore;
        hideVizOverlay();
        showPanel();
      } else {
        _location = restore;
        config.set('lyrics_panel_location', restore);
        config.save();
      }
      return;
    }

    // If lyrics are not visible, hide everything (except editor gets a pass)
    if (!_visible) {
      hideVizOverlay();
      hidePanel(true);
      return;
    }

    if (_location === 'right') {
      hideVizOverlay();
      movePanelToRight();
    } else if (_isVisualizer) {
      hidePanel(true);
      showVizOverlay();
      updateVizOverlay(currentPositionMs());
      return;
    } else {
      hideVizOverlay();
      movePanelToBottom();
    }
    applyVisibility();
  }
}

export function setLyricsLocation(loc: Location): void {
  if (_isEditor) return;
  if (_location === loc) { return; }
  _location = loc;
  config.set('lyrics_panel_location', loc);
  config.save();
  // Sync the arrow button
  const locBtn = _panelEl?.querySelector<HTMLElement>('.lyrics-panel-location-btn');
  if (locBtn) updateLocationArrow(locBtn);
  const movePanel = () => {
    if (loc === 'right') {
      hideVizOverlay();
      movePanelToRight();
      showPanel();
    } else if (_isVisualizer) {
      hidePanel(true);
      showVizOverlay();
      updateVizOverlay(currentPositionMs());
    } else {
      hideVizOverlay();
      movePanelToBottom();
    }
  };
  if (_panelEl) {
    _panelEl.classList.add('lyrics-panel-moving');
    setTimeout(() => {
      movePanel();
      requestAnimationFrame(() => {
        _panelEl?.classList.remove('lyrics-panel-moving');
      });
    }, 180);
  } else {
    movePanel();
  }
}

export function setLyricsFont(font: string): void {
  _font = font;
  config.set('lyrics_font', font);
  applyFont(font);
}

export function setLyricsVisible(visible: boolean): void {
  _visible = visible;
  config.set('lyrics_visible', visible);
  config.save();
  if (_isEditor) {
    showPanel();
    return;
  }
  // Auto-overlay: move to overlay when showing, hide overlay when hiding
  if (_isVisualizer && config.get('auto_overlay_in_viz', true)) {
    if (visible) {
      if (_location !== 'bottom') {
        setLyricsLocation('bottom');
      } else {
        showVizOverlay();
        updateVizOverlay(currentPositionMs());
      }
    } else {
      if (_location === 'bottom') {
        hideVizOverlay();
      } else {
        hidePanel(true);
      }
    }
    return;
  }
  // If visualizer overlay is already active, show/hide it
  if (_isVisualizer && _location === 'bottom') {
    if (visible) {
      showVizOverlay();
      updateVizOverlay(currentPositionMs());
    } else {
      hideVizOverlay();
    }
    return;
  }
  applyVisibility();
}

export function isLyricsVisible(): boolean { return _visible; }

// Hide the lyrics panel + viz overlay when another mode covers the now-playing
// panel (e.g. radio). The user's visibility preference is preserved.
export function hideLyricsForAuxMode(): void {
  hidePanel();
  hideVizOverlay();
}

// Restore the lyrics panel per the user's visibility preference after an
// auxiliary mode (e.g. radio) stops covering the now-playing panel.
export function restoreLyricsVisibility(): void {
  applyVisibility();
}

/** Set custom HTML content in the lyrics panel (e.g., excluded songs list). */
export function setCustomPanelContent(html: string, title?: string): void {
  if (!_isCustomMode) _preCustomVisible = _visible;
  _isCustomMode = true;
  ensurePanel();
  if (_bodyEl) {
    _bodyEl.innerHTML = html;
    const sourceEl = _panelEl?.querySelector<HTMLElement>('.lyrics-panel-source');
    if (sourceEl) sourceEl.textContent = '';
  }
  // Update header title
  const titleEl = _panelEl?.querySelector<HTMLElement>('.lyrics-panel-title');
  if (titleEl && title) titleEl.textContent = title;
  // Hide font and location buttons in custom mode
  const fontBtn = _panelEl?.querySelector<HTMLElement>('.lyrics-panel-hdr-btn-wrap');
  const locBtn = _panelEl?.querySelector<HTMLElement>('.lyrics-panel-hdr-btn-wrap:last-child');
  if (fontBtn) fontBtn.style.display = 'none';
  if (locBtn) locBtn.style.display = 'none';
  // Ensure panel is visible
  if (!_visible) setLyricsVisible(true);
}

/** Clear custom content and restore normal lyrics rendering. */
export function clearCustomPanelContent(): void {
  if (!_isCustomMode) return;
  _isCustomMode = false;
  const restoreVisible = _preCustomVisible;
  _preCustomVisible = null;
  // Restore the lyrics panel to its pre-custom visibility so closing the
  // Smart DJ exclusion list does not force the panel open.
  if (restoreVisible === false) setLyricsVisible(false);
  // Restore header title
  const titleEl = _panelEl?.querySelector<HTMLElement>('.lyrics-panel-title');
  if (titleEl) titleEl.textContent = 'Lyrics';
  // Show font and location buttons
  const fontBtn2 = _panelEl?.querySelector<HTMLElement>('.lyrics-panel-hdr-btn-wrap');
  const locBtn2 = _panelEl?.querySelector<HTMLElement>('.lyrics-panel-hdr-btn-wrap:last-child');
  if (fontBtn2) fontBtn2.style.display = '';
  if (locBtn2) locBtn2.style.display = '';
  renderContent();
}

/** Check if panel is in custom content mode. */
export function isCustomMode(): boolean { return _isCustomMode; }

// ── Internal: Panel element creation ─────────────────────────────────

function ensurePanel(): void {
  if (_panelEl) return;
  const root = document.createElement('div');
  root.id = 'lyrics-panel';
  root.className = 'lyrics-panel';
  root.innerHTML = `
    <div class="lyrics-panel-header" title="Drag to resize">
      <div class="lyrics-panel-hdr-btn-wrap">
        <button class="lyrics-panel-menu-btn" title="Lyrics menu"><i class="fas fa-bars"></i></button>
      </div>
      <span class="lyrics-panel-title">Lyrics</span>
      <span class="lyrics-panel-source"></span>
      <div class="lyrics-panel-hdr-btn-wrap"><button class="lyrics-panel-location-btn" title="Move panel"><i class="fas fa-arrow-left"></i></button></div>
    </div>
    <div class="lyrics-panel-body">
      <div class="lyrics-empty">No lyrics loaded for this song.</div>
    </div>
  `;
  _bodyEl = root.querySelector<HTMLElement>('.lyrics-panel-body');
  const header = root.querySelector<HTMLElement>('.lyrics-panel-header');
  if (header) attachResize(header);
  _panelEl = root;

  // Wire hamburger menu button
  const menuBtn = root.querySelector<HTMLElement>('.lyrics-panel-menu-btn');
  if (menuBtn) {
    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleLyricsMenu(root, menuBtn);
    });
  }

  // Wire the source label: opens the source picker when multiple sources exist.
  const sourceEl = root.querySelector<HTMLElement>('.lyrics-panel-source');
  if (sourceEl) {
    sourceEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (_lyricsSources.length > 1) toggleSourceMenu(sourceEl);
    });
  }
  _translationEnabled = config.get('lyrics_translation_visible', false) as boolean;

  // Wire location arrow
  const locBtn = root.querySelector<HTMLElement>('.lyrics-panel-location-btn');
  if (locBtn) {
    updateLocationArrow(locBtn);
    locBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (_isEditor) {
        const track = getPlayerState().track;
        if (track?.id) {
          const target = '#/editor?song=' + track.id;
          if (window.location.hash !== target) {
            window.location.hash = target;
          } else {
            // Already at this editor URL - force reload by navigating away and back
            window.location.hash = '/home';
            setTimeout(() => { window.location.hash = target; }, 50);
          }
        }
        return;
      }
      setLyricsLocation(_location === 'right' ? 'bottom' : 'right');
      updateLocationArrow(locBtn);
    });
  }

  // Apply the custom scrollbar (app-wide theming)
  import('../ui/scrollbar.js').then(m => {
    if (_bodyEl) _scrollbarHandle = m.applyScrollbar(_bodyEl, _panelEl!);
  });
}

function updateLocationArrow(btn: HTMLElement): void {
  const icon = btn.querySelector('i');
  if (!icon) return;
  if (_isEditor) {
    icon.className = 'fas fa-arrow-left';
    btn.title = 'Send to editor';
    return;
  }
  icon.className = _location === 'right' ? 'fas fa-arrow-left' : 'fas fa-arrow-right';
  btn.title = _location === 'right' ? 'Move to bottom' : 'Move to right';
}

// ── Font dropdown ──

let _fontDropdownEl: HTMLElement | null = null;
let _fontDropdownVisible = false;
let _cachedFonts: {label: string, value: string}[] = [{ label: 'System Default', value: 'system' }];

function preloadFonts(): void {
  import('../../bridge.js').then(bridge => {
    const raw = bridge.getSystemFonts();
    const json = (raw && typeof raw.then === 'function') ? raw : Promise.resolve(raw);
    Promise.resolve(json).then((fontsJson) => {
      try {
        const fonts = JSON.parse(fontsJson || '[]');
        if (fonts.length === 0) return;
        const unique = [...new Set(fonts)].sort();
        _cachedFonts = [{ label: 'System Default', value: 'system' }];
        for (const font of unique) {
          if (['sans', 'serif', 'cursive', 'fantasy', 'monospace', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace'].includes(font.toLowerCase())) continue;
          const clean = font.replace(/\s*\[.*?\]\s*/g, '').trim();
          const val = clean.replace(/\s+/g, '-');
          _cachedFonts.push({ label: clean, value: val });
        }
      } catch (_) {}
    });
  });
}

// Pre-load fonts when bridge is ready, or retry on bridge-ready
preloadFonts();
document.addEventListener('bridge-ready', preloadFonts);

function toggleFontDropdown(panel: HTMLElement, anchor: HTMLElement): void {
  if (_fontDropdownVisible) {
    hideFontDropdown();
    return;
  }
  buildFontDropdown(panel, anchor);
  _fontDropdownVisible = true;
}

function hideFontDropdown(): void {
  if (_fontDropdownEl) {
    _fontDropdownEl.style.display = 'none';
    _fontDropdownEl = null;
  }
  _fontDropdownVisible = false;
}

function buildFontDropdown(panel: HTMLElement, anchor: HTMLElement): void {
  if (_fontDropdownEl) _fontDropdownEl.remove();

  const dropdown = document.createElement('div');
  dropdown.className = 'lyrics-font-dropdown';

  // Ensure fonts are loaded
  preloadFonts();

  // Render with cached fonts
  renderFontOptions(dropdown, _cachedFonts, panel);

  // Position dropdown based on panel location
  const anchorRect = anchor.getBoundingClientRect();
  const panelRect = panel.getBoundingClientRect();
  const baseStyle = 'background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; padding:4px 0; z-index:10; min-width:160px; max-height:300px; overflow-y:auto; box-shadow:0 4px 12px rgba(0,0,0,0.3);';
  if (_location === 'right') {
    // Open to the left of the panel, aligned with button top
    dropdown.style.cssText = `position:fixed; right:${window.innerWidth - panelRect.left + 4}px; top:${anchorRect.top}px; ${baseStyle}`;
  } else {
    // Bottom center - above the anchor
    dropdown.style.cssText = `position:fixed; left:${anchorRect.left}px; bottom:${window.innerHeight - anchorRect.top + 4}px; ${baseStyle}`;
  }
  document.body.appendChild(dropdown);
  _fontDropdownEl = dropdown;

  // Apply custom scrollbar after DOM insert
  import('../ui/scrollbar.js').then(m => m.applyScrollbar(dropdown));

  // Close on outside click (requires both mousedown and click outside dropdown AND scrollbar)
  let _mouseDownOutside = false;
  const closeHandler = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    if (target.closest('#eq-modal') || target.closest('.aria-scrollbar')) return;
    if (dropdown.contains(target) || target === anchor) return;
    if (e.type === 'mousedown') _mouseDownOutside = true;
    else if (e.type === 'click' && _mouseDownOutside) {
      _mouseDownOutside = false;
      if (_fontDropdownVisible) hideFontDropdown();
      document.removeEventListener('mousedown', closeHandler);
      document.removeEventListener('click', closeHandler);
    }
  };
  setTimeout(() => {
    document.addEventListener('mousedown', closeHandler);
    document.addEventListener('click', closeHandler);
  }, 0);
}

function renderFontOptions(dropdown: HTMLElement, fonts: {label: string, value: string}[], panel: HTMLElement): void {
  dropdown.innerHTML = '';
  for (const font of fonts) {
    const item = document.createElement('div');
    item.className = 'lyrics-font-option';
    item.style.cssText = 'padding:6px 12px; cursor:pointer; font-size:calc(13px + var(--font-offset)); color:var(--text-main);';
    if (font.value === _font) {
      item.style.color = 'var(--accent)';
      item.style.fontWeight = '600';
    }
    item.textContent = font.label;
    item.style.fontFamily = font.value === 'system'
      ? '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
      : `'${font.value}', sans-serif`;

    // Live hover preview
    item.addEventListener('mouseenter', () => {
      const fontStack = font.value === 'system'
        ? '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
        : `'${font.label}', sans-serif`;
      if (_bodyEl) _bodyEl.style.fontFamily = fontStack;
      if (_panelEl) _panelEl.style.fontFamily = fontStack;
      if (_vizOverlayEl) {
        _vizOverlayEl.querySelectorAll<HTMLElement>('.viz-line').forEach(el => {
          el.style.fontFamily = fontStack;
        });
      }
    });
    item.addEventListener('mouseleave', () => {
      if (_bodyEl) _bodyEl.style.fontFamily = '';
      if (_panelEl) _panelEl.style.fontFamily = '';
      if (_vizOverlayEl) {
        _vizOverlayEl.querySelectorAll<HTMLElement>('.viz-line').forEach(el => {
          el.style.fontFamily = '';
        });
      }
    });

    // Select on click
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      setLyricsFont(font.value);
      hideFontDropdown();
    });

    dropdown.appendChild(item);
  }
}

function getCurrentFontStack(): string {
  return _font === 'system'
    ? '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
    : `'${_font.replace(/-/g, ' ')}, sans-serif`;
}

// ── Internal: Lyrics menu (hamburger) ────────────────────────────────

let _lyricsMenuEl: HTMLElement | null = null;
let _lyricsMenuVisible = false;

function toggleLyricsMenu(panel: HTMLElement, anchor: HTMLElement): void {
  if (_lyricsMenuVisible) {
    hideLyricsMenu();
    return;
  }
  buildLyricsMenu(panel, anchor);
  _lyricsMenuVisible = true;
}

function hideLyricsMenu(): void {
  if (_lyricsMenuEl) {
    _lyricsMenuEl.remove();
    _lyricsMenuEl = null;
  }
  _lyricsMenuVisible = false;
}

function buildLyricsMenu(panel: HTMLElement, anchor: HTMLElement): void {
  if (_lyricsMenuEl) _lyricsMenuEl.remove();
  const menu = document.createElement('div');
  menu.className = 'lyrics-menu-dropdown';

  const itemStyle = 'padding:7px 12px; cursor:pointer; font-size:calc(13px + var(--font-offset)); color:var(--text-main); display:flex; align-items:center; gap:8px; white-space:nowrap;';
  const iconStyle = 'width:16px; text-align:center; color:var(--text-muted); font-size:calc(12px + var(--font-offset));';

  // Toggle Translate (show/hide the song's manually-entered translations)
  const toggle = document.createElement('div');
  toggle.className = 'lyrics-menu-item';
  toggle.style.cssText = itemStyle;
  toggle.innerHTML = `<i class="fas fa-language" style="${iconStyle}"></i>Toggle Translate<i class="fas fa-check" style="margin-left:auto; color:var(--accent); display:${_translationEnabled ? 'inline-block' : 'none'};" data-lyrics-menu-check></i>`;
  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    hideLyricsMenu();
    setTranslationEnabled(!_translationEnabled);
  });
  menu.appendChild(toggle);

  // Refresh lyrics: drop cached online/legacy local data, re-read sidecars
  // from disk, and perform a fresh online lookup.
  const currentTrack = getPlayerState().track;
  if (currentTrack?.id) {
    const relookup = document.createElement('div');
    relookup.className = 'lyrics-menu-item';
    relookup.style.cssText = itemStyle;
    relookup.innerHTML = `<i class="fas fa-rotate" style="${iconStyle}"></i>Refresh Lyrics`;
    relookup.addEventListener('click', (e) => {
      e.stopPropagation();
      hideLyricsMenu();
      const track = getPlayerState().track;
      if (!track?.id) return;
      (async () => {
        await bridgeClearLyricsCache(track.id, 'online');
        await bridgeClearLyricsCache(track.id, 'local');
        await bridgeSetLastSource(track.id, '');
        await loadLyricsForCurrentTrack(track);
      })();
    });
    menu.appendChild(relookup);
  }

  // Separator
  const sep = document.createElement('div');
  sep.style.cssText = 'height:1px; background:var(--border); margin:4px 0;';
  menu.appendChild(sep);

  // Lyrics Style (font) - reuses the existing font dropdown + placement logic.
  const style = document.createElement('div');
  style.className = 'lyrics-menu-item';
  style.style.cssText = itemStyle;
  style.innerHTML = `<i class="fas fa-font" style="${iconStyle}"></i>Lyrics Style`;
  style.addEventListener('click', (e) => {
    e.stopPropagation();
    hideLyricsMenu();
    toggleFontDropdown(panel, anchor);
  });
  menu.appendChild(style);

  // Position - same logic as the font dropdown.
  const anchorRect = anchor.getBoundingClientRect();
  const panelRect = panel.getBoundingClientRect();
  const baseStyle = 'background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; padding:4px 0; z-index:10; min-width:170px; box-shadow:0 4px 12px rgba(0,0,0,0.3);';
  if (_location === 'right') {
    menu.style.cssText = `position:fixed; right:${window.innerWidth - panelRect.left + 4}px; top:${anchorRect.top}px; ${baseStyle}`;
  } else {
    menu.style.cssText = `position:fixed; left:${anchorRect.left}px; bottom:${window.innerHeight - anchorRect.top + 4}px; ${baseStyle}`;
  }
  document.body.appendChild(menu);
  _lyricsMenuEl = menu;

  // Close on outside click.
  let _mouseDownOutside = false;
  const closeHandler = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    if (target.closest('.aria-scrollbar')) return;
    if (menu.contains(target) || target === anchor) return;
    if (e.type === 'mousedown') _mouseDownOutside = true;
    else if (e.type === 'click' && _mouseDownOutside) {
      _mouseDownOutside = false;
      if (_lyricsMenuVisible) hideLyricsMenu();
      document.removeEventListener('mousedown', closeHandler);
      document.removeEventListener('click', closeHandler);
    }
  };
  setTimeout(() => {
    document.addEventListener('mousedown', closeHandler);
    document.addEventListener('click', closeHandler);
  });
}

// ── Internal: Positioning ────────────────────────────────────────────

function movePanelToRight(): void {
  if (!_panelEl) return;
  detachPanel();
  _panelEl.classList.remove('hidden');
  const panel = document.getElementById('now-playing-panel');
  if (!panel) { setTimeout(movePanelToRight, 50); return; }
  panel.appendChild(_panelEl);

  // Clear all bottom-mode inline styles
  _panelEl.style.position = '';
  _panelEl.style.zIndex = '';
  _panelEl.style.bottom = '';
  _panelEl.style.left = '';
  _panelEl.style.right = '';
  _panelEl.style.width = '';
  _panelEl.style.height = '';

  stopBottomResizeObserver();

  _panelEl.classList.remove('bottom');
  _panelEl.classList.add('right');

  if (_isEditor) {
    applyEditorPosition();
  } else {
    applyRightPanelPosition();
  }
  startQueueCountObserver();
}

function updatePlaylistPadding(): void {
  const lists = [
    document.getElementById('library-now-playing'),
    document.getElementById('cdp-queue-list'),
  ];
  if (!_panelEl || _isEditor || !_visible || _location !== 'right') {
    for (const list of lists) if (list) list.style.paddingBottom = '';
    return;
  }
  const panel = document.getElementById('now-playing-panel');
  if (!panel) return;
  const panelRect = panel.getBoundingClientRect();
  const top = parseInt(_panelEl.style.top || '0', 10);
  const bottom = parseInt(_panelEl.style.bottom || '0', 10);
  let lyricsH = panelRect.height - top - bottom;
  for (const list of lists) {
    if (!list) continue;
    // Don't let the bottom-padding collapse the scroll area when the lyrics
    // panel is full height - always keep a usable slice of the list visible.
    const maxPad = Math.max(0, list.clientHeight - 160);
    const pad = Math.min(lyricsH, maxPad);
    list.style.paddingBottom = pad > 0 ? `${pad}px` : '';
  }
}

/** Bottom anchor for the right-mode lyrics panel: distance from the panel's
 *  bottom to the top of the bottom bars (queue count / Smart DJ), so the
 *  panel can never cover them. Falls back to the panel's bottom if the bars
 *  aren't rendered yet. */
function rightPanelBottomPx(panelRect: DOMRect): number {
  // The CD now-playing panel has no queue-count / Smart DJ footer, so a
  // lyrics panel covering it should extend all the way to the global player.
  if (_cdLyricsMode) return 0;
  const queueCount = document.getElementById('lmp-queue-count');
  const countRect = queueCount ? queueCount.getBoundingClientRect() : null;
  const smartDj = document.getElementById('lmp-smartdj');
  const smartRect = smartDj ? smartDj.getBoundingClientRect() : null;
  const anchorTop = countRect ? countRect.top : (smartRect ? smartRect.top : panelRect.bottom);
  const bottomBarsH = (smartRect && countRect)
    ? (smartRect.bottom - countRect.top)
    : (smartRect ? smartRect.height : (countRect ? countRect.height : 0));
  return Math.max(bottomBarsH, panelRect.bottom - anchorTop);
}

function applyRightPanelPosition(): void {
  if (!_panelEl || _isEditor) return;
  const panel = document.getElementById('now-playing-panel');
  if (!panel) return;
  const panelRect = panel.getBoundingClientRect();

  // Bottom: anchored above the bottom bars (queue count / Smart DJ), clamped
  // so the panel can never extend past the now-playing panel's bounds (or
  // collapse below the minimum height) - dragging the top up must not grow the
  // bottom off the bottom of the app.
  const minH = 80;
  const bottomPx = Math.max(0, Math.min(panelRect.height - minH, rightPanelBottomPx(panelRect)));
  const maxTop = Math.max(0, panelRect.height - bottomPx - minH);

  // Default top: make the panel 250px tall
  if (_panelTop < 0) {
    _panelTop = Math.min(maxTop, Math.max(0, panelRect.height - bottomPx - 250));
  }

  const top = Math.max(0, Math.min(maxTop, _panelTop));

  _panelEl.style.top = `${top}px`;
  _panelEl.style.bottom = `${bottomPx}px`;
  _panelEl.style.left = '0';
  _panelEl.style.right = '0';
  _panelEl.style.width = '';
  _panelEl.style.height = '';
  updatePlaylistPadding();
}

function applyEditorPosition(): void {
  if (!_panelEl) return;
  _panelEl.style.top = '0';
  _panelEl.style.bottom = '0';
  _panelEl.style.left = '0';
  _panelEl.style.right = '0';
  _panelEl.style.width = '';
  _panelEl.style.height = '';
}

export function refreshVizOverlay(): void {
  if (_isVisualizer && _location === 'bottom' && _visible) {
    showVizOverlay();
  }
}

function showVizOverlay(): void {
  // Don't show lyrics overlay when radio is playing (no lyrics for radio)
  if (document.body.classList.contains('radio-active')) return;
  _vizOverlayEl = document.getElementById('lyrics-viz-overlay');
  if (_vizOverlayEl) {
    _vizOverlayEl.style.display = 'block';
  }
  _lastVizLineIdx = -1;
  renderVizAllLines();
  showReturnBtn();
  showFontBtn();
  applyVizFontSize();
  // Position at the current playback position so the first line is centered
  // (not stuck at the top of the visualizer) before playback begins.
  if (getActiveLines().length) {
    updateVizOverlay(currentPositionMs());
  }
}

function hideVizOverlay(): void {
  if (_vizOverlayEl) {
    _vizOverlayEl.style.display = 'none';
    const body = _vizOverlayEl.querySelector<HTMLElement>('.viz-lyrics-body');
    if (body) {
      body.style.transform = '';
      body.innerHTML = '';
    }
    _vizOverlayEl = null;
  }
  hideReturnBtn();
  hideFontBtn();
}

function renderVizAllLines(): void {
  if (!_vizOverlayEl) return;
  const body = _vizOverlayEl.querySelector<HTMLElement>('.viz-lyrics-body');
  if (!body) return;
  const lines = getActiveLines();
  if (!lines.length) { body.innerHTML = ''; return; }

  // Render word-level spans if available, otherwise plain text. With per-word
  // timing off (editor lyrics only), render each line as a single span.
  const perWord = usePerWordLyrics();
  const bgStyling = bgStylingEnabled();
  body.innerHTML = lines.map((line: any, i: number) => {
    const words = perWord ? (line.words || []) : [];
    const isPerChar = words.length > 1 && words.every((w: any) => (w.text || '').trim().length <= 1);
    const perCharCls = isPerChar ? ' viz-line-per-char' : '';
    const transHtml = (_translationEnabled && _translationLines && _translationLines[i])
      ? `<span class="viz-translation">${escHtml(_translationLines[i])}</span>`
      : '';
    if (words.length) {
      const wordsHtml = joinWordTokens(words, (w: any, wi: number) => {
        return `<span class="viz-word${bgStyling && w.role === 'x-bg' ? ' viz-word-bg' : ''}${hasEmoji(w.text || '') ? ' has-emoji' : ''}" data-line="${i}" data-word="${wi}">${escHtml(w.text || '')}</span>`;
      });
      return `<span class="viz-line${perCharCls}" data-line-idx="${i}">${wordsHtml}${transHtml}</span>`;
    }
    return `<span class="viz-line${perCharCls}" data-line-idx="${i}"><span class="viz-word${!perWord && lineIsFullBg(line) ? ' viz-word-bg' : ''}">${escHtml(line.text || '')}</span>${transHtml}</span>`;
  }).join('');
  computeConstantScroll();
}

/** Force a full re-render of the visualizer overlay body (translations,
 *  words) and re-apply highlight/scroll. updateVizOverlay alone skips the
 *  body rebuild when the line count is unchanged. */
function rerenderVizOverlay(): void {
  if (!_isVisualizer || _location !== 'bottom') return;
  if (!_vizOverlayEl) return;
  renderVizAllLines();
  applyVizFontSize();
  updateVizOverlay(currentPositionMs());
}

function updateVizOverlay(positionMs: number): void {
  if (!_isVisualizer || _location !== 'bottom') return;
  if (!_vizOverlayEl) return;
  const lines = getActiveLines();
  if (!lines.length) { hideVizOverlay(); return; }

  const body = _vizOverlayEl.querySelector<HTMLElement>('.viz-lyrics-body');
  const container = _vizOverlayEl.querySelector<HTMLElement>('.viz-scroll-container');
  if (!body || !container) return;

  // Re-render if line count changed (e.g., lyrics reloaded)
  const lineSpans = body.querySelectorAll<HTMLElement>('.viz-line');
  if (lineSpans.length !== lines.length) {
    renderVizAllLines();
    applyVizFontSize();
    const newSpans = body.querySelectorAll<HTMLElement>('.viz-line');
    if (!newSpans.length) return;
    return updateVizOverlay(positionMs);
  }

  // Find current line - prefer a line whose main words are active, but let
  // background-vocal words advance the line once foreground is done.
  const perWord = usePerWordLyrics();
  const idx = findActiveLineIndex(lines, positionMs, perWord);

  // Clear old word highlights
  body.querySelectorAll<HTMLElement>('.viz-word-active, .viz-word-bg-active').forEach(el => {
    el.classList.remove('viz-word-active', 'viz-word-bg-active');
  });
  clearWordFill(body);

  // Per-line mode: light up every line's single span that contains the
  // position, so overlapping lines highlight simultaneously.
  if (!perWord) {
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      const start = lineMainStartMs(line);
      if (positionMs >= start && positionMs < (line.endMs || 0)) {
        const span = lineSpans[li]?.querySelector<HTMLElement>('.viz-word');
        if (span) {
          span.classList.add(lineIsFullBg(line) ? 'viz-word-bg-active' : 'viz-word-active');
        }
      }
    }
  } else {
    // Highlight every word whose group is currently playing, across all lines
    // (overlapping bg vocals from the next line highlight too). Words stay
    // highlighted once their start has passed and reset only when their own
    // group (main, or bg treated as its own line) finishes.
    const bgStyling = bgStylingEnabled();
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      if (!line.words || !line.words.length) continue;
      const wordSpans = lineSpans[li]?.querySelectorAll<HTMLElement>('.viz-word');
      if (!wordSpans) continue;
      const mainEnd = roleGroupEndMs(line, false);
      const bgEnd = roleGroupEndMs(line, true);
      line.words.forEach((w: any, wi: number) => {
        const isBg = w.role === 'x-bg';
        const styleBg = bgStyling && isBg;
        const groupEnd = isBg ? bgEnd : mainEnd;
        if (positionMs >= (w.startMs || 0) && positionMs < groupEnd) {
          const span = wordSpans[wi];
          if (span) {
            if (_wordFill && (_emojiMono || !hasEmoji(w.text || ''))) {
              applyWordFillStyle(span, styleBg, w.startMs || 0, w.endMs || 0, 'viz-word');
            } else {
              span.classList.add(styleBg ? 'viz-word-bg-active' : 'viz-word-active');
            }
          }
        }
      });
    }
  }

  // Set distance-based opacity on each word span (not the line - parent opacity
  // can't be overridden by child active-word classes)
  // During a gap between lines nothing is active: pick the most recently
  // passed line as the reference so its neighborhood stays visible (dimmed)
  // instead of snapping to the first line.
  let refIdx = idx;
  if (refIdx < 0) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (positionMs >= lineMainStartMs(lines[i])) { refIdx = i; break; }
    }
  }
  const dimAll = idx < 0;

  lineSpans.forEach((span, i) => {
    span.classList.toggle('viz-active', i === idx);

    const dist = refIdx >= 0 ? Math.abs(i - refIdx) : (i === 0 ? 1 : 99);
    let lineOp = '1';
    if (dist === 0) lineOp = '1';
    else if (dist === 1) lineOp = '0.4';
    else if (dist === 2) lineOp = '0.15';
    else lineOp = '0';
    if (dimAll) {
      if (dist === 0) lineOp = '0.5';
      else if (dist === 1) lineOp = '0.3';
      else if (dist === 2) lineOp = '0.12';
      else lineOp = '0';
    }

    const wordSpans = span.querySelectorAll<HTMLElement>('.viz-word');
    wordSpans.forEach(ws => {
      if (ws.classList.contains('viz-word-active') || ws.classList.contains('viz-word-bg-active') ||
          ws.classList.contains('viz-word-fill') || ws.classList.contains('viz-word-bg-fill')) {
        ws.style.opacity = '1';
      } else if (dist === 0 && !dimAll) {
        ws.style.opacity = ''; // let CSS handle it (may be dimmed for bg words)
      } else {
        ws.style.opacity = lineOp;
      }
    });

    // Translations dim with their line, matching the regular lyrics' opacity.
    span.querySelectorAll<HTMLElement>('.viz-translation').forEach(ts => {
      ts.style.opacity = lineOp;
    });
  });

  // Scroll to center the reference line (or show first line during intro).
  // Constant mode is position-driven (applied in the rAF loop).
  if (_scrollMode !== 'constant') {
    const targetIdx = refIdx >= 0 ? refIdx : 0;
    if (targetIdx < lineSpans.length) {
      const targetSpan = lineSpans[targetIdx];
      const containerH = container.clientHeight;
      const spanTop = targetSpan.offsetTop;
      const spanH = targetSpan.offsetHeight;
      const offset = (containerH / 2) - (spanTop + spanH / 2);
      if (_scrollMode === 'instant') {
        _vizOffset = offset;
        _lastVizCenter = offset;
        body.style.transform = `translateY(${offset}px)`;
      } else if (_scrollMode === 'slide') {
        if (offset !== _lastVizCenter) {
          startVizSlide(offset);
          _lastVizCenter = offset;
        }
      }
    }
  }

  _lastVizLineIdx = idx;
  if (perWord) syncFillLoop();
}

function showReturnBtn(): void {
  if (!_isVisualizer || _location !== 'bottom' || !_visible) return;
  const wrap = document.getElementById('lyrics-return-btn-wrap');
  if (!wrap) return;
  wrap.classList.add('visible');
  if (_returnBtnHideTimeout) clearTimeout(_returnBtnHideTimeout);
  _returnBtnHideTimeout = setTimeout(() => {
    wrap.classList.remove('visible');
  }, 2500);
}

function hideReturnBtn(): void {
  const wrap = document.getElementById('lyrics-return-btn-wrap');
  if (wrap) wrap.classList.remove('visible');
  if (_returnBtnHideTimeout) { clearTimeout(_returnBtnHideTimeout); _returnBtnHideTimeout = null; }
}

function initReturnBtn(): void {
  const btn = document.getElementById('lyrics-return-btn');
  if (btn) {
    btn.addEventListener('click', () => {
      setLyricsLocation('right');
    });
  }
}

let _fontBtnHideTimeout: ReturnType<typeof setTimeout> | null = null;

function showFontBtn(): void {
  if (!_isVisualizer || _location !== 'bottom' || !_visible) return;
  const wrap = document.getElementById('viz-font-btn-wrap');
  if (!wrap) return;
  wrap.classList.add('visible');
  if (_fontBtnHideTimeout) clearTimeout(_fontBtnHideTimeout);
  _fontBtnHideTimeout = setTimeout(() => {
    wrap.classList.remove('visible');
  }, 2500);
}

function hideFontBtn(): void {
  const wrap = document.getElementById('viz-font-btn-wrap');
  if (wrap) wrap.classList.remove('visible');
  if (_fontBtnHideTimeout) { clearTimeout(_fontBtnHideTimeout); _fontBtnHideTimeout = null; }
}

function initFontBtn(): void {
  const translateBtn = document.getElementById('viz-translate-btn');
  if (translateBtn) {
    translateBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setTranslationEnabled(!_translationEnabled);
    });
  }
  const btn = document.getElementById('viz-font-btn');
  if (btn) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const vizOverlay = document.getElementById('lyrics-viz-overlay');
      if (vizOverlay) toggleFontDropdown(vizOverlay, btn);
    });
  }
  const slider = document.getElementById('viz-font-size-slider') as HTMLInputElement | null;
  if (slider) {
    _vizFontOffset = config.get('viz_font_size_offset', 0) as number;
    slider.value = String(_vizFontOffset);
    applyVizFontSize();
    slider.addEventListener('input', () => {
      _vizFontOffset = parseInt(slider.value, 10);
      config.set('viz_font_size_offset', _vizFontOffset);
      applyVizFontSize();
    });
  }
}

function applyVizFontSize(): void {
  if (!_vizOverlayEl) return;
  resetConstantScroll();
  const base = 18;
  const size = base + _vizFontOffset;
  _vizOverlayEl.querySelectorAll<HTMLElement>('.viz-line').forEach(el => {
    el.style.fontSize = `${size}px`;
  });
}

function movePanelToBottom(): void {
  if (!_panelEl) return;
  detachPanel();
  _panelEl.classList.remove('hidden');
  stopQueueCountObserver();
  const player = document.getElementById('global-player-bar');
  if (!player) { setTimeout(movePanelToBottom, 50); return; }
  player.parentNode?.insertBefore(_panelEl, player);

  _panelEl.classList.remove('right');
  _panelEl.classList.add('bottom');

  const playerRect = player.getBoundingClientRect();
  const content = document.querySelector('.library-content') as HTMLElement | null;
  const contentRect = content?.getBoundingClientRect();

  _panelEl.style.position = 'fixed';
  _panelEl.style.top = '';
  _panelEl.style.width = '';
  _panelEl.style.height = `${config.get('lyrics_panel_height', 250)}px`;
  _panelEl.style.marginLeft = '';
  _panelEl.style.marginRight = '';
  _panelEl.style.bottom = `${window.innerHeight - playerRect.top}px`;
  _panelEl.style.left = contentRect ? `${contentRect.left}px` : '220px';
  _panelEl.style.right = contentRect ? `${window.innerWidth - contentRect.right}px` : '300px';
  _panelEl.style.zIndex = '5';

  startBottomResizeObserver();
}

function startQueueCountObserver(): void {
  stopQueueCountObserver();
  const count = document.getElementById('lmp-queue-count');
  if (!count) return;
  _queueCountObserver = new ResizeObserver(() => {
    if (_isEditor) return;
    applyRightPanelPosition();
  });
  _queueCountObserver.observe(count);
}

function stopQueueCountObserver(): void {
  if (_queueCountObserver) { _queueCountObserver.disconnect(); _queueCountObserver = null; }
}

let _bottomResizeObservers: ResizeObserver[] = [];

function startBottomResizeObserver(): void {
  stopBottomResizeObserver();
  if (!_panelEl || _location !== 'bottom') return;

  const player = document.getElementById('global-player-bar');

  const update = () => {
    if (!_panelEl || _location !== 'bottom') return;
    const playerRect = player?.getBoundingClientRect();
    const content = document.querySelector('.library-content') as HTMLElement | null;
    const contentRect = content?.getBoundingClientRect();
    _panelEl.style.bottom = playerRect ? `${window.innerHeight - playerRect.top}px` : '64px';
    _panelEl.style.left = contentRect ? `${contentRect.left}px` : '220px';
    _panelEl.style.right = contentRect ? `${window.innerWidth - contentRect.right}px` : '300px';
  };

  [document.querySelector('.library-sidebar'), document.getElementById('now-playing-panel'), player].forEach(el => {
    if (!el) return;
    const obs = new ResizeObserver(update);
    obs.observe(el);
    _bottomResizeObservers.push(obs);
  });
}

function stopBottomResizeObserver(): void {
  _bottomResizeObservers.forEach(o => o.disconnect());
  _bottomResizeObservers = [];
}

function detachPanel(): void {
  if (_panelEl && _panelEl.parentNode) {
    _panelEl.parentNode.removeChild(_panelEl);
  }
}

function removePanel(): void {
  stopQueueCountObserver();
  if (_scrollbarHandle) { _scrollbarHandle.destroy(); _scrollbarHandle = null; }
  if (_panelEl && _panelEl.parentNode) {
    _panelEl.parentNode.removeChild(_panelEl);
  }
  _panelEl = null;
  _bodyEl = null;
}

// ── Internal: Visibility ──────────────────────────────────────────────

function radioBlocksLyrics(): boolean {
  return !_isEditor && document.body.classList.contains('radio-active');
}

function applyVisibility(): void {
  if (!_panelEl) return;
  if (radioBlocksLyrics()) {
    hidePanel();
    hideVizOverlay();
    return;
  }
  if (_isEditor || _visible) {
    showPanel();
  } else {
    hidePanel();
  }
}

// Hide the lyrics panel while an audiobook is playing (no lyrics). Kept fully
// isolated from the now-playing list/panel swap - only the lyrics panel's own
// visibility is toggled.
function onAudiobookStateChange(s: any): void {
  if (!_panelEl) return;
  if (s && s.mode === 'playing') {
    _panelEl.classList.add('hidden');
    hideVizOverlay();
  } else if (_isEditor || _visible) {
    _panelEl.classList.remove('hidden');
    _panelEl.style.display = '';
  }
}

function showPanel(): void {
  if (!_panelEl || radioBlocksLyrics()) return;
  // Sync the location arrow
  const locBtn = _panelEl.querySelector<HTMLElement>('.lyrics-panel-location-btn');
  if (locBtn) updateLocationArrow(locBtn);
  if (_isEditor || _location === 'right') {
    const panel = document.getElementById('now-playing-panel');
    if (!_panelEl.parentNode || _panelEl.parentNode !== panel) {
      movePanelToRight();
    } else if (_isEditor) {
      applyEditorPosition();
    } else {
      applyRightPanelPosition();
    }
  } else {
    if (!_panelEl.parentNode || !_panelEl.parentNode.contains(document.getElementById('global-player-bar'))) {
      movePanelToBottom();
    }
  }
  _panelEl.classList.remove('hidden');
  _panelEl.style.display = '';
  // Opening mid-song: the scrollIntoView inside applyHighlight is a no-op while
  // the panel is display:none, so re-run the highlight once laid out to jump
  // straight to the current line instead of waiting for the next line change.
  requestAnimationFrame(() => refreshHighlightOnShow());
}

// Force a fresh highlight + auto-scroll with the live position.
function refreshHighlightOnShow(): void {
  _currentLineIdx = -1;
  _currentLineActive = false;
  _currentWordIdx = -1;
  applyHighlight(currentPositionMs());
}

function hidePanel(): void {
  if (!_panelEl) return;
  _panelEl.classList.add('hidden');
  updatePlaylistPadding();
}

// ── Internal: Resize (draggable header → changes top position) ───────

function attachResize(handle: HTMLElement): void {
  let startY = 0, startVal = 0, resizing = false;
  handle.addEventListener('mousedown', (e) => {
    // Don't start resize when clicking buttons inside the header
    if ((e.target as HTMLElement).closest('button')) return;
    resizing = true;
    startY = e.clientY;
    startVal = _location === 'bottom' ? (_panelEl?.offsetHeight || _panelHeight) : (_isEditor ? 0 : _panelTop);
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!resizing) return;
    if (_isEditor) return;

    if (_location === 'bottom') {
      // Bottom mode: drag changes height, bottom stays anchored to global player
      const delta = startY - e.clientY;
      // Dragging UP → delta positive → height increases
      // Dragging DOWN → delta negative → height decreases
      const minH = 80;
      const maxH = window.innerHeight * 0.5;
      const newH = Math.max(minH, Math.min(maxH, startVal + delta));
      _panelHeight = newH;
      if (_panelEl) _panelEl.style.height = `${newH}px`;
    } else {
      // Right panel mode: drag changes top, bottom stays anchored to queue count
      const delta = startY - e.clientY;
      const newTop = startVal - delta;

      const panel = document.getElementById('now-playing-panel');
      if (!panel) return;
      const panelH = panel.getBoundingClientRect().height;

      const minH = 80;
      // Clamp the bottom anchor above the bottom bars (queue count / Smart DJ)
      // and to the panel's bounds, so dragging the top up can never grow the
      // bottom past the bottom of the app or cover the bottom bars.
      const bottomPx = Math.max(0, Math.min(panelH - minH, rightPanelBottomPx(panel.getBoundingClientRect())));
      const maxTop = Math.max(0, panelH - bottomPx - minH);

      const clampedTop = Math.max(0, Math.min(maxTop, newTop));
      _panelTop = clampedTop;
      if (_panelEl) {
        _panelEl.style.top = `${clampedTop}px`;
        _panelEl.style.bottom = `${bottomPx}px`;
      }
      updatePlaylistPadding();
    }
  });
  document.addEventListener('mouseup', () => {
    if (!resizing) return;
    resizing = false;
    if (_location === 'bottom') {
      config.set('lyrics_panel_height', _panelHeight);
    } else {
      config.set('lyrics_panel_top', _panelTop);
    }
    config.save();
  });
}

// ── Internal: Rendering ──────────────────────────────────────────────

// Detect the lyrics format from a filename extension or by sniffing the content.
// Used for sidecar files and online lyrics (content sniffing).
export function detectLyricsFormat(content: string, extHint?: string): string {
  const ext = (extHint || '').toLowerCase();
  if (['lrc', 'srt', 'vtt', 'ttml', 'txt', 'json', 'lyricsfile', 'srv1', 'srv2', 'srv3', 'audacity'].includes(ext)) {
    return ext;
  }
  const t = (content || '').replace(/^\uFEFF/, '').trimStart();
  if (t.startsWith('<tt') || t.startsWith('<?xml')) return 'ttml';
  if (t.startsWith('WEBVTT')) return 'vtt';
  if (t.startsWith('{')) return 'json';
  const firstLines = t.split('\n');
  const second = firstLines[1] || '';
  if (/^\d{2}:\d{2}:\d{2}[\.,]\d{3}\s*-->/.test(second) && /^\d+$/.test((firstLines[0] || '').trim())) return 'srt';
  if (/^\d{2}:\d{2}:\d{2}[\.,]\d{3}\s*-->/.test(t)) return 'srt';
  return 'lrc';
}

function getActiveLines(): any[] {
  if (_lyricsSource === 'editor') return S.lines || [];
  return _lyricsLines;
}

// Return the raw content and detected format of the currently active lyrics
// source in the panel, or null if nothing is loaded.  The editor uses this
// to avoid re-scanning sidecar files when the user sends panel lyrics in.
// The panel's content only belongs to `track` when its key matches — if the
// panel is showing a different song (e.g. the route's track hasn't finished
// loading yet), null is returned so the editor loads the route song's lyrics.
export function getPanelLyricsContent(track?: any): { content: string; format: string } | null {
  if (_lyricsSource === 'editor' || !_lyricsSources.length) return null;
  if (track) {
    const trackKey = track.id ?? track.path ?? '';
    // Sources must ALREADY be loaded FOR THIS SONG. _sourcesSongKey is only
    // committed after a load completes — unlike _lastSongKey, which tracks
    // the player's current track synchronously and can race ahead of the
    // async source load (handing one song's content to another's route).
    if (trackKey && trackKey !== _sourcesSongKey) return null;
  }
  const active = _lyricsSources.find(s => s.key === _activeSourceKey);
  if (!active || !active.content) return null;
  return { content: active.content, format: active.format };
}

// Per-word timing only applies to lyrics loaded in the editor (S.lines).
// Sidecar/DB/online lyrics always keep per-word rendering when word data exists.
function usePerWordLyrics(): boolean {
  if (_lyricsSource !== 'editor') return true;
  return config.get('per_word_timing', true);
}

// Find the active (current) line for a position. Foreground (main) lyrics win;
// otherwise a background-vocal word advances the line once foreground is done.
// A line stays active through its trailing gap until a later line takes over.
function findActiveLineIndex(lines: any[], positionMs: number, perWord: boolean): number {
  if (!perWord) {
    // Per-line mode: last matching line wins (bg lines can be active).
    let idx = -1;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (positionMs >= lineMainStartMs(l) && positionMs < (l.endMs || 0)) idx = i;
    }
    return idx;
  }
  // Pass 1 - foreground: a line whose main words cover the position wins (this
  // blocks bg from stealing the line while foreground overlaps).
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const ws = l.words || [];
    const mains = ws.filter((w: any) => w.role !== 'x-bg');
    if (mains.length) {
      const start = Math.min(...mains.map((w: any) => w.startMs));
      const end = Math.max(...mains.map((w: any) => w.endMs));
      if (positionMs >= start && positionMs < end) return i;
    } else if (!ws.length && positionMs >= (l.startMs || 0) && positionMs < (l.endMs || 0)) {
      // Wordless line - treat as foreground.
      return i;
    }
  }
  // Pass 2 - background: any word (incl. bg) containing the position advances
  // the current line once foreground is done.
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.words || !l.words.length) continue;
    if (l.words.some((w: any) => positionMs >= (w.startMs || 0) && positionMs < (w.endMs || 0))) return i;
  }
  // Pass 3 - trailing gap: keep the most recently overlapping line active.
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (positionMs >= lineMainStartMs(l) && positionMs < (l.endMs || 0)) idx = i;
  }
  return idx;
}

function isCurrentTrackInEditor(): boolean {
  const track = getPlayerState().track;
  if (!track) return false;
  const trackBase = String(track.path || '').split(/[\\/]/).pop() || '';
  if (!trackBase) return false;
  return (!!S.audioFullname && S.audioFullname === trackBase)
    || (!!S.audioFilename && S.audioFilename === trackBase);
}

function bgStylingEnabled(): boolean {
  return !isCurrentTrackInEditor() || !!config.get('bg_vocals_enabled', true);
}

// A line is a full background-vocal line: every word is bg, or (for wordless
// lines) the whole text is wrapped in parens.
function lineIsFullBg(line: any): boolean {
  if (!bgStylingEnabled()) return false;
  if (line.words && line.words.length > 0) {
    return line.words.every((w: any) => w.role === 'x-bg');
  }
  return /^\(.+\)$/.test((line.text || '').trim());
}

function determineEditorMatch(track: any): boolean {
  if (_isEditor && S.lines && S.lines.length > 0) return true;
  if (!S.audioFilename || !track) return false;
  const trackBase = (track.path || '').split('/').pop() || '';
  return S.audioFilename === trackBase || (S.audioFullname || '') === trackBase;
}

// ── Lyrics translation ──

function updateTranslateBtn(): void {
  const check = _lyricsMenuEl?.querySelector<HTMLElement>('[data-lyrics-menu-check]');
  if (check) check.style.display = _translationEnabled ? 'inline-block' : 'none';
  const vizBtn = document.getElementById('viz-translate-btn');
  if (vizBtn) vizBtn.classList.toggle('active', _translationEnabled);
}

function setTranslationEnabled(on: boolean): void {
  // The toggle only shows/hides translations - it never triggers a translate.
  // State is per song (DB); unset songs fall back to the global default.
  _translationEnabled = on;
  const track = getPlayerState().track;
  if (track && track.id != null) {
    bridgeSetLyricsTranslationVisible(track.id, on ? 1 : 0);
  }
  updateTranslateBtn();
  renderContent();
  rerenderVizOverlay();
  if (on) void ensureTranslation();
}

/** Load the per-song "show translation" flag, falling back to the global
 *  default for songs that have never been toggled. */
async function loadTranslationVisibleForTrack(track: any): Promise<void> {
  let on = config.get('lyrics_translation_visible', false) as boolean;
  if (track && track.id != null) {
    try {
      const raw = await new Promise<string>((res) => bridgeGetLyricsTranslationVisible(track.id, res));
      const parsed = JSON.parse(raw || '{"visible":-1}');
      const v = parsed.visible;
      if (v === 1 || v === 0) on = v === 1;
    } catch (_) {}
  }
  _translationEnabled = on;
  updateTranslateBtn();
}

/** Re-apply the current song's per-song translation-visibility flag (used
 *  after the settings "set all" switch changes every song). */
export async function refreshTranslationVisibleState(): Promise<void> {
  const track = getPlayerState().track;
  if (!track || !track.path) return;
  await loadTranslationVisibleForTrack(track);
  renderContent();
  rerenderVizOverlay();
  if (_translationEnabled) void ensureTranslation();
}

async function ensureTranslation(): Promise<void> {
  if (_cdLyricsMode) return;
  if (!_translationEnabled) return;
  const track = getPlayerState().track;
  if (!track || !track.path) return;
  const lines = getActiveLines();
  if (!lines.length) { _translationLines = null; return; }

  const key = track.id ?? track.path;
  if (_translationKey === key && _translationLines) return;
  _translationKey = key;

  // 1. DB cache
  try {
    if (track.id != null) {
      const cached = await bridgeGetLyricsTranslation(track.id);
      if (cached) {
        _translationLines = cached.split('\n');
        renderContent();
        rerenderVizOverlay();
        return;
      }
    }
  } catch (_) {}

  // 2. Sidecar file (parent format), aligned by line index
  try {
    const sidecar = await bridgeFindTranslationForAudio(track.path);
    if (sidecar) {
      const fetchUrl = localUrl(sidecar);
      const content = await fetchTextOrGzip(fetchUrl);
      if (content) {
        const ext = sidecar.split('.').pop()?.toLowerCase() || '';
        const cues = parseContent(content, detectLyricsFormat(content, ext)) || [];
        _translationLines = cues.map((c: any) => c.text || '');
        renderContent();
        rerenderVizOverlay();
        return;
      }
    }
  } catch (_) {}

  _translationLines = null;
}

async function loadLyricsForCurrentTrack(track: any): Promise<void> {
  const token = ++_lyricsLoadToken;
  _translationKey = '';
  _translationLines = null;
  _lyricsLoading = true;
  // Sources are being (re)loaded — mark them as belonging to no song until
  // the load commits below, so no consumer can read one song's content while
  // another song's load is in flight.
  _sourcesSongKey = '';
  hideSourceMenu();
  renderContent();
  if (!track || !track.path) {
    _lyricsSources = [];
    _activeSourceKey = '';
    _lyricsSource = 'none';
    _lyricsLines = [];
    _lyricsLoading = false;
    renderContent();
    return;
  }
  await loadTranslationVisibleForTrack(track);
  const editorMode = determineEditorMatch(track);
  if (editorMode) {
    // A file is loaded in the editor. Keep the panel body mirroring the
    // editor content, but fall through to source collection so the source
    // dropdown stays usable — the user can pick a different source and send
    // it into the editor via the location arrow.
    _lyricsSource = 'editor';
    _lyricsFormat = 'lrc';
    _lyricsLoading = false;
    resetPopFired(currentPositionMs());
    renderContent();
  }

  const sources: LyricsSource[] = [];

  // Collect every sidecar file (not just the first), plus DB cache + online.
  try {
    const files = await listLyricsFiles(track.path);
    if (token !== _lyricsLoadToken) return;
    for (const path of files) {
      if (token !== _lyricsLoadToken) return;
      try {
        const fetchUrl = localUrl(path);
        const content = await fetchTextOrGzip(fetchUrl);
        if (!content) continue;
        const ext = path.split('.').pop()?.toLowerCase() || '';
        let format = detectLyricsFormat(content, ext);
        let lines = parseContent(content, format) || [];
        let timed = lines.length > 0;
        // Timestamp-less file (e.g. a plain .lrc): keep it as a text source so
        // it can be picked manually, but never auto-selected over timed ones.
        if (!lines.length) {
          const txt = parseContent(content, 'txt') || [];
          if (txt.length) { format = 'txt'; lines = txt; timed = false; }
        }
        sources.push({ key: 'file:' + path, label: 'local (' + ext + ')', format, lines, timed, content });
      } catch (_) {}
    }
  } catch (_) {}

  // Online: use the cached online result if present, otherwise a fresh lookup.
  if (track.id) {
    try {
      const { content: onlineCached, format: onlineFmt } = await bridgeGetLyrics(track.id, 'online');
      if (token !== _lyricsLoadToken) return;
      if (onlineCached && onlineCached.length > 0) {
        let fmt = onlineFmt || detectLyricsFormat(onlineCached);
        let lines = parseContent(onlineCached, fmt) || [];
        let timed = lines.length > 0;
        if (!lines.length) {
          const txt = parseContent(onlineCached, 'txt') || [];
          if (txt.length) { fmt = 'txt'; lines = txt; timed = false; }
        }
        if (lines.length) {
          sources.push({ key: 'online', label: 'online', format: fmt, lines, timed, content: onlineCached });
        }
      }
    } catch (_) {}
  }
  const artist = (track as any).artist || '';
  const title = (track as any).title || '';
  if (!sources.some(s => s.key === 'online') && artist && title) {
    try {
      const { searchLRCLibApi } = await import('../../import-export.js');
      const match = await searchLRCLibApi(title, artist);
      if (token !== _lyricsLoadToken) return;
      if (match && (match.syncedLyrics || match.plainLyrics)) {
        const content = match.syncedLyrics || match.plainLyrics;
        let fmt = detectLyricsFormat(content);
        let lines = parseContent(content, fmt) || [];
        let timed = lines.length > 0;
        if (!lines.length) {
          const txt = parseContent(content, 'txt') || [];
          if (txt.length) { fmt = 'txt'; lines = txt; timed = false; }
        }
        sources.push({ key: 'online', label: 'online', format: fmt, lines, timed, content });
        // Cache the fresh result so the next play uses the cached online entry.
        if (track.id && content && lines.length) {
          bridgeSaveLyrics(track.id, content, 'online', fmt);
        }
      }
    } catch (_) {}
  }

  // Auto-pick: restore user's last selection if still available, otherwise
  // prefer local sidecar files (ARL > TTML > LRC > rest — the Python
  // listLyricsFiles extension order already yields ARL first), then online.
  const pick = (pred: (s: LyricsSource) => boolean) => sources.find(pred);
  let chosen: LyricsSource | null = null;

  // Restore last-selected source if it still exists.
  if (track.id) {
    try {
      const lastKey = await bridgeGetLastSource(track.id);
      if (lastKey) {
        chosen = pick(s => s.key === lastKey) || null;
      }
    } catch (_) {}
  }

  if (!chosen) {
    chosen =
      pick(s => s.timed && s.key.startsWith('file:')) ||
      pick(s => s.key.startsWith('file:')) ||
      pick(s => s.key === 'online') || null;
  }

  _lyricsSources = sources;
  // Sources now belong to this song — commit the key so consumers can
  // safely read panel content for it.
  _sourcesSongKey = track.id ?? track.path ?? '';
  if (chosen) {
    _activeSourceKey = chosen.key;
    _lyricsLines = chosen.lines;
    _lyricsFormat = chosen.format;
    if (editorMode) {
      // Panel body keeps mirroring the editor; picking a source explicitly
      // (selectLyricsSource) is what flips it to that source and lets the
      // arrow send it into the editor. Don't rewrite last_source just from
      // opening the editor.
      _lyricsSource = 'editor';
    } else {
      _lyricsSource = chosen.key.startsWith('file:') ? 'sidecar' : 'online';
      cacheActiveSource();
    }
  } else {
    _activeSourceKey = '';
    _lyricsLines = [];
    _lyricsFormat = '';
    _lyricsSource = editorMode ? 'editor' : 'none';
  }
  _lyricsLoading = false;
  resetPopFired(currentPositionMs());
  renderContent();
  ensureTranslation();
}

// Remember the active source. Online lyrics are also cached in the DB; local
// sidecar files are already the source of truth and are never duplicated.
function cacheActiveSource(): void {
  const trackId = getPlayerState().track?.id;
  const src = _lyricsSources.find(s => s.key === _activeSourceKey);
  if (!trackId || !src || !src.content) return;
  if (src.key === 'online') {
    bridgeSaveLyrics(trackId, src.content, 'online', src.format);
  }
  bridgeSetLastSource(trackId, _activeSourceKey);
}

function selectLyricsSource(key: string): void {
  const src = _lyricsSources.find(s => s.key === key);
  if (!src) return;
  _activeSourceKey = key;
  _lyricsLines = src.lines;
  _lyricsFormat = src.format;
  _lyricsSource = src.key.startsWith('file:') ? 'sidecar' : 'online';
  cacheActiveSource();
  renderContent();
}

function hideSourceMenu(): void {
  if (_sourceMenuEl) { _sourceMenuEl.remove(); _sourceMenuEl = null; }
}

function toggleSourceMenu(anchor: HTMLElement): void {
  if (_sourceMenuEl) { hideSourceMenu(); return; }
  if (_lyricsSources.length < 2) return;
  const menu = document.createElement('div');
  menu.className = 'lyrics-menu-dropdown';
  const itemStyle = 'padding:7px 12px; cursor:pointer; font-size:calc(13px + var(--font-offset)); color:var(--text-main); display:flex; align-items:center; gap:8px; white-space:nowrap;';
  _lyricsSources.forEach(src => {
    const item = document.createElement('div');
    item.className = 'lyrics-menu-item';
    item.style.cssText = itemStyle;
    const active = src.key === _activeSourceKey;
    const note = src.timed ? '' : ' <span style="color:var(--text-muted); font-size:calc(11px + var(--font-offset));">(no timing)</span>';
    const check = active ? '<i class="fas fa-check" style="margin-left:auto; color:var(--accent);"></i>' : '';
    item.innerHTML = `<span>${escHtml(src.label)}${note}</span>${check}`;
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      hideSourceMenu();
      selectLyricsSource(src.key);
    });
    menu.appendChild(item);
  });

  const anchorRect = anchor.getBoundingClientRect();
  const panelRect = _panelEl?.getBoundingClientRect();
  const baseStyle = 'background:var(--bg-dark); border:1px solid var(--border); border-radius:6px; padding:4px 0; z-index:12; min-width:150px; box-shadow:0 4px 12px rgba(0,0,0,0.3);';
  if (_location === 'right' && panelRect) {
    menu.style.cssText = `position:fixed; right:${window.innerWidth - panelRect.left + 4}px; top:${anchorRect.top}px; ${baseStyle}`;
  } else {
    menu.style.cssText = `position:fixed; left:${anchorRect.left}px; bottom:${window.innerHeight - anchorRect.top + 4}px; ${baseStyle}`;
  }
  document.body.appendChild(menu);
  _sourceMenuEl = menu;

  let _mouseDownOutside = false;
  const closeHandler = (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest('.aria-scrollbar')) return;
    if (menu.contains(t) || t === anchor) return;
    if (e.type === 'mousedown') _mouseDownOutside = true;
    else if (e.type === 'click' && _mouseDownOutside) {
      _mouseDownOutside = false;
      hideSourceMenu();
      document.removeEventListener('mousedown', closeHandler);
      document.removeEventListener('click', closeHandler);
      document.removeEventListener('keydown', onKey);
    }
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      hideSourceMenu();
      document.removeEventListener('mousedown', closeHandler);
      document.removeEventListener('click', closeHandler);
      document.removeEventListener('keydown', onKey);
    }
  };
  document.addEventListener('mousedown', closeHandler);
  document.addEventListener('click', closeHandler);
  document.addEventListener('keydown', onKey);
}

function renderContent(): void {
  // Don't overwrite custom content (e.g., excluded songs list)
  if (_isCustomMode) return;
  // Update source label in header. With multiple sources it becomes a dropdown
  // to pick which one to display.
  const sourceEl = _panelEl?.querySelector<HTMLElement>('.lyrics-panel-source');
  if (sourceEl) {
    if (_lyricsSources.length > 1) {
      const active = _lyricsSources.find(s => s.key === _activeSourceKey);
      sourceEl.textContent = active ? active.label : '';
      sourceEl.classList.add('lyrics-source-btn');
      sourceEl.title = 'Choose lyrics source';
    } else {
      if (_lyricsSource === 'editor') sourceEl.textContent = 'editor';
      else if (_lyricsSource === 'sidecar') sourceEl.textContent = 'local';
      else if (_lyricsSource === 'online') sourceEl.textContent = 'online';
      else sourceEl.textContent = '';
      sourceEl.classList.remove('lyrics-source-btn');
    }
  }

  if (!_bodyEl) {
    updateVizOverlay(currentPositionMs());
    return;
  }

  if (_lyricsLoading) {
    _bodyEl.innerHTML = '<div style="display:flex; flex-direction:column; align-items:center; justify-content:center; padding:40px 20px; gap:12px;"><div style="width:28px; height:28px; border:3px solid var(--border); border-top-color:var(--accent); border-radius:50%; animation:lmp-spin 0.8s linear infinite;"></div><span style="font-size:calc(13px + var(--font-offset)); color:var(--text-muted);">Looking up lyrics…</span></div>';
    _currentLineIdx = -1;
    _currentWordIdx = -1;
    return;
  }

  const lines = getActiveLines();
  if (!lines.length) {
    _bodyEl.innerHTML = '<div class="lyrics-empty">No lyrics found for this song.<br><span style="font-size: calc(12px + var(--font-offset)); opacity:0.7;">Open the Lyrics Editor to add some.</span></div>';
    _currentLineIdx = -1;    _currentWordIdx = -1;
    return;
  }
  const perWord = usePerWordLyrics();
  const bgStyling = bgStylingEnabled();
  const html = lines.map((line: any, lineIdx: number) => {
    const words = perWord ? (line.words || []) : [];
    const isPerChar = words.length > 1 && words.every((w: any) => (w.text || '').trim().length <= 1);
    const perCharCls = isPerChar ? ' lyrics-line-per-char' : '';
    const wordsHtml = words.length
      ? joinWordTokens(words, (w: any, wi: number) => {
          return `<span class="lyrics-word${bgStyling && w.role === 'x-bg' ? ' lyrics-word-bg' : ''}${hasEmoji(w.text || '') ? ' has-emoji' : ''}" data-line="${lineIdx}" data-word="${wi}">${escHtml(w.text || '')}</span>`;
        })
      : `<span class="lyrics-word${!perWord && lineIsFullBg(line) ? ' lyrics-word-bg' : ''}">${escHtml(line.text || '')}</span>`;
    const transHtml = (_translationEnabled && _translationLines && _translationLines[lineIdx])
      ? `<div class="lyrics-translation">${escHtml(_translationLines[lineIdx])}</div>`
      : '';
    return `<div class="lyrics-line${perCharCls}" data-line="${lineIdx}">${wordsHtml}${transHtml}</div>`;
  }).join('');
  _bodyEl.innerHTML = html;
  _currentLineIdx = -1;
  _currentWordIdx = -1;
  computeConstantScroll();
  applyHighlight(currentPositionMs());
  updateVizOverlay(currentPositionMs());
}

function escHtml(s: string): string {
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML;
}

function applyHighlight(positionMs: number): void {
  if (!_bodyEl || _isCustomMode) return;
  const lines = getActiveLines();
  const perWord = usePerWordLyrics();
  const newLineIdx = findActiveLineIndex(lines, positionMs, perWord);
  const lineEls = _bodyEl.querySelectorAll<HTMLElement>('.lyrics-line');

  // During a gap between lines nothing is active. Use the most recently passed
  // line as the classification boundary so past lines stay dimmed instead of
  // the whole lyric block flipping to "future" (which caused a visible flicker).
  let refIdx = newLineIdx;
  if (refIdx < 0) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (positionMs >= lineMainStartMs(lines[i])) { refIdx = i; break; }
    }
  }
  const hasActive = newLineIdx >= 0;

  if (refIdx !== _currentLineIdx || hasActive !== _currentLineActive) {
    lineEls.forEach((el) => {
      el.classList.remove('lyrics-line-active', 'lyrics-line-past', 'lyrics-line-future');
    });
    lineEls.forEach((el, i) => {
      if (i < refIdx) el.classList.add('lyrics-line-past');
      else if (i === refIdx) el.classList.add(hasActive ? 'lyrics-line-active' : 'lyrics-line-past');
      else el.classList.add('lyrics-line-future');
    });
    _currentLineIdx = refIdx;
    _currentLineActive = hasActive;
    if (hasActive && refIdx >= 0 && lineEls[refIdx]) {
      // Only touch the native scroll while the panel is actually laid out.
      const body = _bodyEl;
      if (body && body.offsetParent !== null) {
        const target = panelCenterScrollTop(lineEls[refIdx]);
        if (_scrollMode === 'instant') {
          body.scrollTop = target;
        } else if (_scrollMode === 'slide') {
          startPanelSlide(target);
        }
        // 'constant': position-driven, handled in the rAF loop.
      }
    }
  }

  // Clear ALL word highlights
  const oldActiveWords = _bodyEl.querySelectorAll<HTMLElement>('.lyrics-word-active, .lyrics-word-bg-active');
  oldActiveWords.forEach((el) => {
    el.classList.remove('lyrics-word-active', 'lyrics-word-bg-active');
  });
  clearWordFill(_bodyEl);

  // Per-line mode: light up every line's single span that contains the
  // position, so overlapping lines highlight simultaneously.
  if (!perWord) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const start = lineMainStartMs(line);
      if (positionMs >= start && positionMs < (line.endMs || 0)) {
        const lineEl = lineEls[i];
        if (lineEl) {
          const span = lineEl.querySelector<HTMLElement>('.lyrics-word');
          if (span) {
            span.classList.add(lineIsFullBg(line) ? 'lyrics-word-bg-active' : 'lyrics-word-active');
          }
        }
      }
    }
    _currentWordIdx = -1;
    stopFillLoop(); // no per-word pops/fill in whole-line mode
    return;
  }

  // Highlight every word whose group is currently playing. Words stay
  // highlighted once their start has passed and only reset when their own
  // group (main words of the line, or bg words treated as their own line)
  // finishes.
  const bgStyling = bgStylingEnabled();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.words || !line.words.length) continue;
    const lineEl = lineEls[i];
    if (!lineEl) continue;
    const wordSpans = lineEl.querySelectorAll<HTMLElement>('.lyrics-word');
    const mainEnd = roleGroupEndMs(line, false);
    const bgEnd = roleGroupEndMs(line, true);
    line.words.forEach((w: any, wi: number) => {
      const isBg = w.role === 'x-bg';
      const styleBg = bgStyling && isBg;
      const groupEnd = isBg ? bgEnd : mainEnd;
      if (positionMs >= (w.startMs || 0) && positionMs < groupEnd) {
        const span = wordSpans[wi];
        if (span) {
          if (_wordFill && (_emojiMono || !hasEmoji(w.text || ''))) {
            applyWordFillStyle(span, styleBg, w.startMs || 0, w.endMs || 0, 'lyrics-word');
          } else {
            span.classList.add(styleBg ? 'lyrics-word-bg-active' : 'lyrics-word-active');
          }
        }
      }
    });
  }
  _currentWordIdx = -1;
  syncFillLoop();
}

// ── Internal: Subscriptions ──────────────────────────────────────────

function onCdStateChange(s: any): void {
  const player = getPlayerState();
  if (s?.playerActive && player.isPlaying && player.track?.path
      && !String(player.track.path).startsWith("cdda://")) {
    if (_cdLyricsMode) {
      _cdLyricsMode = false;
      _cdLyricsTrackKey = "";
      _cdLyricsTrack = null;
      _cdLyricsPos = 0;
      _cdLyricsDur = 0;
    }
    return;
  }
  if (s && s.playerActive) {
    const wasCd = _cdLyricsMode;
    _cdLyricsMode = true;
    _cdLyricsPos = s.positionMs || 0;
    _cdLyricsDur = s.durationMs || s.currentTrack?.duration_ms || 0;
    _livePosMs = _cdLyricsPos;
    _lastTickWall = performance.now();
    _isPlaying = !!s.isPlaying;

    const track = s.currentTrack;
    const discId = s.activeDrive?.disc_id || "";
    const key = track
      ? `${discId}|${track.index ?? -1}|${track.title || ""}|${track.artist || ""}`
      : "";
    if (!track) {
      if (!wasCd) {
        _cdLyricsTrackKey = "";
        _cdLyricsTrack = null;
        loadLyricsForCurrentTrack(null);
      }
    } else if (key !== _cdLyricsTrackKey) {
      _cdLyricsTrackKey = key;
      _cdLyricsTrack = {
        path: `cdda://${s.activeDrive?.device || ""}#${track.number || 0}`,
        title: track.title || "",
        artist: track.artist || "",
        album: track.album || "",
      };
      loadLyricsForCurrentTrack(_cdLyricsTrack);
    }

    if (_visible) {
      if (!wasCd) showPanel();
      applyHighlight(_cdLyricsPos);
      if (_isVisualizer && _location === "bottom") updateVizOverlay(_cdLyricsPos);
    }
    return;
  }

  if (_cdLyricsMode) {
    _cdLyricsMode = false;
    _cdLyricsTrackKey = "";
    _cdLyricsTrack = null;
    _cdLyricsPos = 0;
    _cdLyricsDur = 0;
    const p = getPlayerState();
    _livePosMs = p.positionMs || 0;
    _lastTickWall = performance.now();
    _isPlaying = !!p.isPlaying;
    _lastSongKey = p.track?.id ?? p.track?.path ?? "";
    loadLyricsForCurrentTrack(p.track);
    applyVisibility();
    if (p.track) applyHighlight(_livePosMs);
  }
}

function onPlayerStateChange(s: { positionMs: number; track: any; isPlaying?: boolean }): void {
  if (_cdLyricsMode) {
    // Library playback is authoritative. If the main player is actually
    // playing a real file, leave CD lyrics mode even if a stale CD state
    // event hasn't cleared yet.
    if (!s.track || !s.isPlaying) return;
    _cdLyricsMode = false;
    _cdLyricsTrackKey = "";
    _cdLyricsTrack = null;
    _cdLyricsPos = 0;
    _cdLyricsDur = 0;
    _lastSongKey = "";
  }
  // Anchor the live-position clock for the 60fps fill loop.
  _livePosMs = s.positionMs || 0;
  _lastTickWall = performance.now();
  if (typeof s.isPlaying === 'boolean') _isPlaying = s.isPlaying;
  const rawId = s.track?.id;
  const trackId = rawId != null && Number(rawId) > 0
    ? rawId
    : (s.track?.path ?? '');
  if (trackId !== _lastSongKey) {
    _lastSongKey = trackId;
    loadLyricsForCurrentTrack(s.track);
  } else {
    if (_bodyEl) applyHighlight(s.positionMs || 0);
    if (_isVisualizer && _location === 'bottom') updateVizOverlay(s.positionMs || 0);
  }
}

function onBgStylingChanged(): void {
  if (_cdLyricsMode || _isCustomMode) return;
  renderContent();
  rerenderVizOverlay();
}

function onLyricsDataChanged(): void {
  if (_cdLyricsMode) return;
  if (determineEditorMatch(getPlayerState().track)) {
    _lyricsSource = 'editor';
    // Merge: editor-toggle-on lines use their manual translation; everything
    // else keeps whatever auto-translate/cache produced (don't clobber it).
    const prev = _translationLines || [];
    _translationLines = (S.lines || []).map((l: any, i: number) =>
      l.translationEnabled ? (l.translation || '') : (prev[i] || '')
    );
    renderContent();
    rerenderVizOverlay();
  }
}

function onLyricsReload(): void {
  if (_cdLyricsMode) {
    if (_cdLyricsTrack) loadLyricsForCurrentTrack(_cdLyricsTrack);
    return;
  }
  const track = getPlayerState().track;
  if (track) loadLyricsForCurrentTrack(track);
}

function applyFont(font: string): void {
  const root = document.documentElement;
  root.style.setProperty('--lyrics-font', buildFontStack(font));
  resetConstantScroll();
}
