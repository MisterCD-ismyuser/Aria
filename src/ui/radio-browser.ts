import * as bridge from '../../bridge.js';
import * as config from '../../config.js';
import { escHtml, localUrl } from './shared.js';

let _stations: any[] = [];
let _favorites: any[] = [];

// Local favicon cache: remote URL -> cached local path (in-memory mirror of
// the on-disk cache under $XDG_DATA_HOME/Aria/covers/radio, plus in-flight dedup).
const _faviconCache = new Map<string, string>();
const _faviconInflight = new Map<string, Promise<string>>();
// Deferred favicon resolution queue - cards paint immediately with a
// placeholder, then icons are swapped in a few per tick (avoids one blocking
// bridge call per card during render).
const _faviconQueue: string[] = [];
const _faviconQueued = new Set<string>();
let _faviconDrainTimer: ReturnType<typeof setTimeout> | null = null;

async function resolveFavicon(url: string): Promise<string> {
  if (!url) return '';
  const cached = _faviconCache.get(url);
  if (cached !== undefined) return cached;
  const inflight = _faviconInflight.get(url);
  if (inflight) return inflight;
  const p = bridge.cacheRadioFavicon(url).then((path: string) => {
    if (path) _faviconCache.set(url, path);
    return path;
  }).catch(() => '');
  _faviconInflight.set(url, p);
  try {
    return await p;
  } finally {
    _faviconInflight.delete(url);
  }
}

function swapFaviconImgs(url: string, localPath: string): void {
  const local = localUrl(localPath);
  document.querySelectorAll<HTMLElement>(`#radio-card-grid img[data-favicon="${url}"]`).forEach((el) => {
    const img = el as HTMLImageElement;
    if (!img.isConnected) return;
    if (img.src !== local) {
      img.src = local;
      img.style.display = '';
    }
    const icon = img.nextElementSibling as HTMLElement | null;
    if (icon && icon.classList.contains('fa-radio')) icon.style.display = 'none';
  });
}

function enqueueFavicon(url: string): void {
  if (!url || _faviconQueued.has(url)) return;
  _faviconQueued.add(url);
  _faviconQueue.push(url);
  if (_faviconDrainTimer) return;
  _faviconDrainTimer = setTimeout(drainFaviconQueue, 30);
}

async function drainFaviconQueue(): Promise<void> {
  _faviconDrainTimer = null;
  const batch = _faviconQueue.splice(0, 20);
  for (const url of batch) _faviconQueued.delete(url);
  await Promise.all(batch.map((url) =>
    resolveFavicon(url).then((localPath) => {
      if (localPath) swapFaviconImgs(url, localPath);
    })
  ));
  if (_faviconQueue.length) _faviconDrainTimer = setTimeout(drainFaviconQueue, 30);
}
let _currentTab = 'favorites';
let _viewMode: 'detailed' | 'compact' = 'detailed';
let _cacheRefreshing = false;
let _searchTimer: ReturnType<typeof setTimeout> | null = null;
let _metadataTimer: ReturnType<typeof setInterval> | null = null;
let _isPlaying = false;
let _isRadioPaused = false;
let _countryNames: string[] = [];
let _currentStationFavicon = '';
let _currentStationUrl = '';

let _positionMs = 0;
let _behindMs = 0;

// While paused, the Python side stops sending position updates, so we advance
// the "behind live" counter with real time until playback resumes.
let _pausedTimer: number | null = null;
let _pausedAt = 0;
let _pausedBehindBase = 0;

function startPausedCounter(): void {
  _pausedAt = Date.now();
  _pausedBehindBase = _behindMs;
  if (_pausedTimer !== null) return;
  _pausedTimer = window.setInterval(() => {
    _behindMs = _pausedBehindBase + (Date.now() - _pausedAt);
    updateRadioProgress();
  }, 1000);
}

function stopPausedCounter(): void {
  if (_pausedTimer !== null) {
    clearInterval(_pausedTimer);
    _pausedTimer = null;
  }
}

const BATCH_SIZE = 100;
const PAGE_SIZE = 100;
let _hasMore = true;
let _isSearching = false;
let _renderedCount = 0;
let _filteredStations: any[] = [];
let _scrollHandler: (() => void) | null = null;
let _appendInFlight = false;

async function loadFavorites(): Promise<void> {
  try { _favorites = JSON.parse(await bridge.getRadioFavorites()); } catch { _favorites = []; }
}

function saveFavorites(): void {
  bridge.saveRadioFavorites(JSON.stringify(_favorites));
}

const TEMPLATE_WRAPPER = `
  <div id="radio-content-wrap" style="display:flex; flex-direction:column; height:100%; padding:24px 0;"></div>
`;

const HEADER_TEMPLATE = `
  <div class="library-page-sticky">
    <div style="display:flex; align-items:center; gap:16px; margin-bottom:16px; padding-bottom:12px; border-bottom:1px solid var(--border); flex-wrap:wrap;">
      <h3 style="margin:0; font-size:calc(18px + var(--font-offset)); font-weight:600; color:var(--text-main);">Internet Radio</h3>
      <div class="library-search-bar">
        <i class="fas fa-search"></i>
        <input type="text" id="radio-search" placeholder="Search stations..." style="flex:1;">
      </div>
      <select id="radio-genre-filter" style="background:var(--bg-panel); color:var(--text-main); border:1px solid var(--border); border-radius:4px; padding:4px 8px; font-size:calc(12px + var(--font-offset));">
        <option value="">All Genres</option>
      </select>
      <select id="radio-country-filter" style="background:var(--bg-panel); color:var(--text-main); border:1px solid var(--border); border-radius:4px; padding:4px 8px; font-size:calc(12px + var(--font-offset));">
        <option value="">All Countries</option>
      </select>
    </div>
    <div style="display:flex; align-items:flex-end; justify-content:space-between; gap:12px; margin-bottom:12px;">
      <div class="cd-tabs" role="tablist" aria-label="Radio tabs" style="flex:1;">
        <button class="cd-tab active" id="radio-tab-favs" role="tab">Favorites</button>
        <button class="cd-tab" id="radio-tab-browse" role="tab">Browse</button>
      </div>
      <div style="display:flex; gap:4px; padding-bottom:6px;">
        <button class="view-toggle-btn" id="radio-view-compact" title="Compact View"><i class="fas fa-list"></i></button>
        <button class="view-toggle-btn active" id="radio-view-detailed" title="Detailed View"><i class="fas fa-grip"></i></button>
      </div>
    </div>
  </div>
  <div id="radio-card-grid" class="track-card-grid">
    <div style="grid-column:1/-1; padding:40px; text-align:center; color:var(--text-muted);">
      <i class="fas fa-spinner fa-spin" style="font-size:calc(24px + var(--font-offset)); opacity:0.5;"></i>
    </div>
  </div>
`;

export async function initRadioSection(): Promise<void> {
  const section = document.getElementById('section-radio');
  if (!section) return;
  if (section.dataset.radioInit) return;
  section.dataset.radioInit = '1';

  await loadFavorites();
  bridge.warmRadioCache();

  section.innerHTML = TEMPLATE_WRAPPER;
  const wrap = document.getElementById('radio-content-wrap');
  if (!wrap) return;
  wrap.innerHTML = HEADER_TEMPLATE;

  wireEvents();
  initCountryFilter();
  switchTab('favorites', true);
  startMetadataPolling();

  // Swap rendered station cards to the locally-cached favicon once its
  // background download completes.
  bridge.onFaviconCached((url: string, path: string) => {
    if (!url || !path) return;
    _faviconCache.set(url, path);
    const local = localUrl(path);
    document.querySelectorAll<HTMLElement>('#radio-card-grid img[data-favicon]').forEach((el) => {
      if (el.dataset.favicon !== url) return;
      const img = el as HTMLImageElement;
      if (img.isConnected && img.src !== local) {
        img.src = local;
        img.style.display = '';
      }
      const icon = img.nextElementSibling as HTMLElement | null;
      if (icon && icon.classList.contains('fa-radio')) icon.style.display = 'none';
    });
  });

  // Weekly cache refresh finished: reload the full catalog, re-render browse,
  // and allow failed favicons to be retried.
  bridge.onRadioCacheDone(() => {
    _cacheRefreshing = false;
    bridge.clearRadioFaviconFailures();
    reloadRadioCache();
  });

  // Catalog warm-parse finished: country/genre dropdowns derive from the cached
  // catalog, so (re)populate them now that the cache is in memory.
  bridge.onRadioWarmDone(() => {
    initCountryFilter();
    populateGenres();
  });

  bridge.onPlayerEvent((name: string, payload: any) => {
    if (name === 'radio_state' && payload.state === 'stopped') {
      _isPlaying = false;
      _isRadioPaused = false;
      _positionMs = 0;
      _behindMs = 0;
      stopPausedCounter();
      updateCardPlayingState();
      import('./visualizer.ts').then(m => m.onRadioStateChanged('stopped'));
    }
    if (name === 'radio_state' && payload.state === 'paused') {
      _isRadioPaused = true;
      startPausedCounter();
      updatePlayerPauseState();
      import('./visualizer.ts').then(m => m.onRadioStateChanged('paused'));
    }
    if (name === 'radio_state' && payload.state === 'playing') {
      _isRadioPaused = false;
      stopPausedCounter();
      updatePlayerPauseState();
      import('./visualizer.ts').then(m => m.onRadioStateChanged('playing'));
    }
    if (name === 'radio_position') {
      _positionMs = payload.position_ms ?? 0;
      _behindMs = payload.behind_ms ?? 0;
      // If paused, restart the live-behind counter from the fresh value
      if (_pausedTimer !== null) {
        _pausedAt = Date.now();
        _pausedBehindBase = _behindMs;
      }
      updateRadioProgress();
    }
    if ((name === 'state_changed' || name === 'ab_state_changed') && payload.state === 'playing') {
      if (_isPlaying) stopRadio();
    }
  });

  const liveBtn = document.getElementById('gpb-radio-live');
  if (liveBtn) {
    liveBtn.addEventListener('click', () => seekRadio(1.0));
  }
}

function wireEvents(): void {
  const search = document.getElementById('radio-search') as HTMLInputElement;
  if (search) {
    search.addEventListener('input', () => {
      if (_searchTimer) clearTimeout(_searchTimer);
      _searchTimer = setTimeout(doSearch, 300);
    });
  }
  document.getElementById('radio-tab-browse')?.addEventListener('click', () => switchTab('browse'));
  document.getElementById('radio-tab-favs')?.addEventListener('click', () => switchTab('favorites'));
  document.getElementById('radio-genre-filter')?.addEventListener('change', doSearch);
  document.getElementById('radio-country-filter')?.addEventListener('change', doSearch);

  _viewMode = config.get('radio_view_mode', 'detailed');
  const compactBtn = document.getElementById('radio-view-compact');
  const detailedBtn = document.getElementById('radio-view-detailed');
  if (compactBtn && detailedBtn) {
    compactBtn.classList.toggle('active', _viewMode === 'compact');
    detailedBtn.classList.toggle('active', _viewMode === 'detailed');
    compactBtn.addEventListener('click', () => {
      _viewMode = 'compact';
      config.set('radio_view_mode', 'compact');
      compactBtn.classList.add('active');
      detailedBtn.classList.remove('active');
      renderCurrentTab();
    });
    detailedBtn.addEventListener('click', () => {
      _viewMode = 'detailed';
      config.set('radio_view_mode', 'detailed');
      detailedBtn.classList.add('active');
      compactBtn.classList.remove('active');
      renderCurrentTab();
    });
  }
}

function renderCurrentTab(): void {
  const grid = document.getElementById('radio-card-grid');
  if (grid) {
    grid.className = _viewMode === 'compact' ? 'track-card-grid' : 'artist-grid';
  }
  if (_currentTab === 'favorites') {
    renderFavorites();
  } else {
    renderStations(_stations);
  }
}

function switchTab(tab: string, deferRender = false): void {
  _currentTab = tab;

  document.querySelectorAll('#radio-tab-browse, #radio-tab-favs').forEach(b => b.classList.remove('active'));
  const btnId = tab === 'favorites' ? 'radio-tab-favs' : 'radio-tab-browse';
  const btn = document.getElementById(btnId);
  if (btn) btn.classList.add('active');
  if (deferRender) return; // caller (page enter) probes + renders

  const grid = document.getElementById('radio-card-grid');
  if (grid) grid.className = _viewMode === 'compact' ? 'track-card-grid' : 'artist-grid';
  probeOrRetry().then((reachable) => {
    if (!grid) return;
    if (!reachable) return;
    hideOfflineOverlay();
    if (_currentTab !== tab) return;
    if (tab === 'favorites') {
      renderFavorites();
    } else {
      fetchStations().then((ok) => {
        if (ok && _currentTab === tab) renderStations(_stations);
      });
    }
  });
}

const FETCH_TIMEOUT_MS = 15000;
const PROBE_TIMEOUT_MS = 5000;
const PROBE_CACHE_TTL_MS = 15000;
let _probeOk: boolean | null = null;
let _probeAt = 0;

async function probeReachable(force?: boolean, maxAgeMs = PROBE_CACHE_TTL_MS): Promise<boolean> {
  if (!force && _probeOk !== null && Date.now() - _probeAt < maxAgeMs) {
    return _probeOk;
  }
  const res = await withTimeout(bridge.checkRadioReachable(), PROBE_TIMEOUT_MS, 'probe').catch(() => '0');
  _probeOk = res === '1';
  _probeAt = Date.now();
  return _probeOk;
}

const PROBE_RETRIES = 3;
const PROBE_RETRY_GAP_MS = 5000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Probe once; on failure blur the radio area with a spinner and retry up to
 *  PROBE_RETRIES more times (5s apart). If all fail, show the offline overlay.
 *  Returns true when reachable, false otherwise (overlay shown). */
async function probeOrRetry(force?: boolean, maxAgeMs = PROBE_CACHE_TTL_MS): Promise<boolean> {
  const first = await probeReachable(force, maxAgeMs);
  if (first) return true;

  showProbeBlur();
  let reachable = false;
  for (let i = 0; i < PROBE_RETRIES; i++) {
    if (i > 0) await delay(PROBE_RETRY_GAP_MS);
    reachable = await probeReachable(true);
    if (reachable) break;
  }
  hideProbeBlur();
  if (!reachable) showOfflineOverlay();
  return reachable;
}

/** Probe on every visit to the radio page and show the correct view:
 *  offline overlay when there's no internet, otherwise the current tab.
 *  Favorites render immediately (local data) so the first paint never waits
 *  on the network probe; the probe only decides the offline overlay. */
export async function refreshRadioOnlineState(): Promise<void> {
  await initRadioSection();
  if (_currentTab === 'favorites') {
    renderFavorites();
  } else if (!_stations.length) {
    fetchStations().then((ok) => {
      if (ok && _currentTab === 'browse') renderStations(_stations);
    });
  }
  const reachable = await probeOrRetry(true);
  if (!reachable) return;
  hideOfflineOverlay();
  if (_currentTab === 'favorites') {
    renderFavorites();
  } else {
    // Cards (if any) are already in the DOM - just re-render if we have no
    // stations yet; otherwise leave them untouched so scroll is preserved.
    if (!_stations.length) {
      fetchStations().then((ok) => {
        if (ok && _currentTab === 'browse') renderStations(_stations);
      });
    }
  }
}

function withTimeout<T>(p: Promise<T> | T, ms: number, label: string): Promise<T> {
  return Promise.race([
    Promise.resolve(p),
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`radio fetch timeout: ${label}`)), ms)),
  ]);
}

let _offlineOverlay: HTMLElement | null = null;

function getOfflineOverlay(): HTMLElement {
  if (_offlineOverlay && _offlineOverlay.isConnected) return _offlineOverlay;
  const el = document.createElement('div');
  el.id = 'radio-offline-overlay';
  el.style.cssText = 'position:fixed; z-index:50; display:none; flex-direction:column; align-items:center; justify-content:center; gap:12px; background:var(--bg-dark); text-align:center; color:var(--text-muted);';
  document.body.appendChild(el);
  _offlineOverlay = el;
  return el;
}

// Covers the visible #library-content area (where the radio page lives) so it
// stays put over the cards while the page scrolls underneath.
function positionFixedOverlay(el: HTMLElement): void {
  const lc = document.getElementById('library-content');
  if (!lc) return;
  const r = lc.getBoundingClientRect();
  el.style.top = r.top + 'px';
  el.style.left = r.left + 'px';
  el.style.width = r.width + 'px';
  el.style.height = r.height + 'px';
}

function positionOfflineOverlay(): void {
  positionFixedOverlay(getOfflineOverlay());
}

let _probeBlur: HTMLElement | null = null;

function getProbeBlur(): HTMLElement {
  if (_probeBlur && _probeBlur.isConnected) return _probeBlur;
  const el = document.createElement('div');
  el.id = 'radio-probe-blur';
  el.style.cssText = 'position:fixed; z-index:49; display:none; align-items:center; justify-content:center; background:rgba(0,0,0,0.25); backdrop-filter:blur(5px); -webkit-backdrop-filter:blur(5px);';
  document.body.appendChild(el);
  _probeBlur = el;
  return el;
}

function positionProbeBlur(): void {
  positionFixedOverlay(getProbeBlur());
}

function showProbeBlur(): void {
  const el = getProbeBlur();
  if (!el.innerHTML) {
    el.innerHTML = '<i class="fas fa-spinner fa-spin" style="font-size:calc(28px + var(--font-offset)); color:var(--text-muted);"></i>';
  }
  positionProbeBlur();
  el.style.display = 'flex';
}

function hideProbeBlur(): void {
  if (_probeBlur) _probeBlur.style.display = 'none';
}

function showOfflineOverlay(): void {
  const el = getOfflineOverlay();
  if (!el.innerHTML) {
    el.innerHTML = `
      <i class="fas fa-wifi" style="font-size:calc(28px + var(--font-offset)); opacity:0.4;"></i>
      <div>Can't reach the radio service - check your internet connection.</div>
      <button id="radio-retry-btn" style="padding:8px 18px; background:var(--accent); color:var(--text-main); border:0; border-radius:6px; cursor:pointer; font-family:inherit; font-size:calc(13px + var(--font-offset));">
        <i class="fas fa-rotate-right" style="margin-right:6px;"></i>Retry
      </button>`;
    const retry = el.querySelector('#radio-retry-btn');
    if (retry) retry.addEventListener('click', () => refreshRadioOnlineState());
  }
  positionOfflineOverlay();
  el.style.display = 'flex';
}

function hideOfflineOverlay(): void {
  if (_offlineOverlay) _offlineOverlay.style.display = 'none';
}

/** Hide the offline overlay when leaving the radio section. */
export function hideRadioOfflineOverlay(): void {
  hideOfflineOverlay();
}

window.addEventListener('resize', () => {
  if (_offlineOverlay && _offlineOverlay.style.display === 'flex') positionOfflineOverlay();
  if (_probeBlur && _probeBlur.style.display === 'flex') positionProbeBlur();
});

async function fetchStations(force?: boolean): Promise<boolean> {
  if (!force && _stations.length) return true;

  const grid = document.getElementById('radio-card-grid');
  if (!grid) return false;

  // Probe (blur + retries on failure) - if we can't reach the radio service,
  // the overlay shows and we return without touching any existing cards.
  const reachable = await probeOrRetry(!!force);
  if (!reachable) return false;
  hideOfflineOverlay();

  // Phase 1: load the top slice for an instant first paint (small payload).
  _hasMore = true;
  const cached500 = await bridge.loadRadioStations(100, 0).catch(() => '');
  if (cached500) {
    try {
      _stations = JSON.parse(cached500);
      _hasMore = _stations.length >= PAGE_SIZE;
      if (_stations.length) {
        populateGenres();
        if (_currentTab === 'browse') renderStations(_stations);
      }
    } catch (e) {
      console.log(`[aria-player] Cache parse failed: ${e}`);
      _stations = [];
    }
  }

  // Warm the in-memory catalog on the backend (for cached search) without
  // ever shipping the 74MB catalog to the browser.
  bridge.warmRadioCache();

  // Auto-refresh the cache in the background when it's stale or a partial
  // refresh is pending (resumes where a previous run left off).
  const needs = await bridge.needsRadioRefresh().catch(() => '0');
  if (needs === '1' && !_cacheRefreshing) {
    _cacheRefreshing = true;
    bridge.refreshRadioStations();
  }

  // No cache at all (first run): quick 500 fetch for a fast first paint.
  if (!_stations.length) {
    try {
      const json = await withTimeout(bridge.searchRadioStations('', 500), FETCH_TIMEOUT_MS, 'stations');
      _stations = JSON.parse(json || '[]');
      if (!_stations.length) {
        showOfflineOverlay();
        return false;
      }
      populateGenres();
      if (_currentTab === 'browse') renderStations(_stations);
    } catch {
      showOfflineOverlay();
      return false;
    }
  }

  return true;
}

async function reloadRadioCache(): Promise<void> {
  bridge.warmRadioCache();
  populateGenres();
  doSearch();
}

function loadTopStations(): void {
  if (_currentTab !== 'browse') return;  // never clobber the favorites view
  resetFilterSelection();
  renderStations(_stations);
}

function doSearch(): void {
  if (_currentTab !== 'browse') return;  // search/filter only applies to browse
  const query = (document.getElementById('radio-search') as HTMLInputElement)?.value.trim().toLowerCase() || '';
  const genreVal = (document.getElementById('radio-genre-filter') as HTMLSelectElement)?.value || '';
  const countryVal = (document.getElementById('radio-country-filter') as HTMLSelectElement)?.value || '';
  _isSearching = !!(query || genreVal || countryVal);

  // Search/filter runs over the full cached catalog server-side (Python),
  // keeping the 74MB catalog out of the browser.
  probeOrRetry().then(async (reachable) => {
    if (!reachable) return;
    hideOfflineOverlay();
    if (!_isSearching) {
      // No filters: browse mode - render the accumulated paged list.
      renderStations(_stations);
      return;
    }
    const json = await bridge.searchCachedRadioStations(query, genreVal, countryVal).catch(() => '[]');
    let filtered: any[] = [];
    try { filtered = JSON.parse(json || '[]'); } catch {}
    renderStations(filtered);
  });
}

function resetFilterSelection(): void {
  const genreSelect = document.getElementById('radio-genre-filter') as HTMLSelectElement;
  const countrySelect = document.getElementById('radio-country-filter') as HTMLSelectElement;
  if (genreSelect) genreSelect.value = '';
  if (countrySelect) countrySelect.value = '';
  const search = document.getElementById('radio-search') as HTMLInputElement;
  if (search) search.value = '';
}

const _COUNTRY_NORMALIZE: Record<string, string> = {
  'united states of america': 'United States',
  'usa': 'United States',
  'us': 'United States',
  'u.s.a.': 'United States',
  'u.s.': 'United States',
  'uk': 'United Kingdom',
  'great britain': 'United Kingdom',
  'gb': 'United Kingdom',
  'england': 'United Kingdom',
  'scotland': 'United Kingdom',
  'wales': 'United Kingdom',
  'northern ireland': 'United Kingdom',
  'south korea': 'Korea, Republic of',
  'republic of korea': 'Korea, Republic of',
  'russia': 'Russian Federation',
  'czech republic': 'Czechia',
  'iran': 'Iran, Islamic Republic of',
  'syria': 'Syrian Arab Republic',
  'moldova': 'Moldova, Republic of',
  'vietnam': 'Viet Nam',
  'laos': "Lao People's Democratic Republic",
  'north korea': "Korea, Democratic People's Republic of",
  'taiwan': 'Taiwan, Province of China',
  'palestine': 'Palestine, State of',
  'brunei': 'Brunei Darussalam',
  'curacao': 'Curaçao',
  'réunion': 'Reunion',
  'türkiye': 'Turkey',
};

function normalizeCountry(raw: string): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  return _COUNTRY_NORMALIZE[lower] || trimmed;
}

async function populateGenres(): Promise<void> {
  const raw = await bridge.getRadioGenres().catch(() => '[]');
  let genres: string[] = [];
  try { genres = JSON.parse(raw || '[]'); } catch {}

  const genreSelect = document.getElementById('radio-genre-filter') as HTMLSelectElement;
  if (genreSelect) {
    const currentVal = genreSelect.value;
    genreSelect.innerHTML = '<option value="">All Genres</option>';
    for (const g of genres) {
      const opt = document.createElement('option');
      opt.value = g;
      opt.textContent = g;
      genreSelect.appendChild(opt);
    }
    if (currentVal && genreSelect.querySelector(`option[value="${CSS.escape(currentVal)}"]`)) {
      genreSelect.value = currentVal;
    }
  }
}

async function initCountryFilter(): Promise<void> {
  const raw = await bridge.getRadioCountries();
  let countries: { name: string; stationcount: number }[] = [];
  try { countries = JSON.parse(raw || '[]'); } catch {}

  const countrySelect = document.getElementById('radio-country-filter') as HTMLSelectElement;
  if (!countrySelect) return;

  const seen = new Set<string>();
  countrySelect.innerHTML = '<option value="">All Countries</option>';
  const names: string[] = [];
  for (const c of countries) {
    const normalized = normalizeCountry(c.name);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    names.push(normalized);
    const opt = document.createElement('option');
    opt.value = normalized;
    opt.textContent = normalized;
    countrySelect.appendChild(opt);
  }
  _countryNames = names;
}

function renderStations(stations: any[]): void {
  hideOfflineOverlay();
  const grid = document.getElementById('radio-card-grid');
  if (!grid) return;
  grid.className = _viewMode === 'compact' ? 'track-card-grid' : 'artist-grid';

  _filteredStations = stations;
  _renderedCount = 0;
  grid.innerHTML = '';

  if (!stations.length) {
    grid.innerHTML = '<div style="grid-column:1/-1; padding:40px; text-align:center; color:var(--text-muted);">No stations found.</div>';
    removeScrollListener();
    return;
  }

  appendBatch(grid);
  setupScrollListener(grid);
}

async function loadNextPage(): Promise<any[]> {
  if (_isSearching || !_hasMore) return [];
  const json = await bridge.loadRadioStations(PAGE_SIZE, _stations.length).catch(() => '[]');
  let page: any[] = [];
  try { page = JSON.parse(json || '[]'); } catch {}
  if (page.length < PAGE_SIZE) _hasMore = false;
  return page;
}

async function appendBatch(grid: HTMLElement): Promise<void> {
  if (_appendInFlight) return;
  _appendInFlight = true;
  try {
    // Re-check connectivity while scrolling (at most once every 2s). On a drop,
    // probeOrRetry blurs + retries, then shows the overlay, but we still render
    // the batch behind it so the list state is preserved for when it returns.
    await probeOrRetry(false, 2000);
    // Browse pagination: fetch the next page when we've rendered everything
    // loaded so far, then keep scrolling into the full catalog.
    if (_renderedCount >= _filteredStations.length) {
      const next = await loadNextPage();
      if (next.length) {
        _stations = _stations.concat(next);
        _filteredStations = _stations;
      }
    }
    const end = Math.min(_renderedCount + BATCH_SIZE, _filteredStations.length);
    const fragment = document.createDocumentFragment();
    for (let i = _renderedCount; i < end; i++) {
      fragment.appendChild(buildStationCard(_filteredStations[i]));
    }
    grid.appendChild(fragment);
    _renderedCount = end;
  } finally {
    _appendInFlight = false;
  }
}

function setupScrollListener(grid: HTMLElement): void {
  removeScrollListener();
  _scrollHandler = () => {
    // Only stop when there's nothing more to page in AND everything's rendered.
    if (!_hasMore && _renderedCount >= _filteredStations.length) return;
    const scrollWrap = document.getElementById('library-content');
    if (!scrollWrap) return;
    const { scrollTop, clientHeight, scrollHeight } = scrollWrap;
    if (clientHeight === 0) return;
    const distFromBottom = scrollHeight - scrollTop - clientHeight;
    if (distFromBottom <= 200) {
      appendBatch(grid);
    }
  };
  const scrollWrap = document.getElementById('library-content');
  if (scrollWrap) {
    scrollWrap.addEventListener('scroll', _scrollHandler, { passive: true });
  }
}

export function stopRadioScrollListener(): void {
  removeScrollListener();
}

function removeScrollListener(): void {
  if (_scrollHandler) {
    const scrollWrap = document.getElementById('library-content');
    if (scrollWrap) scrollWrap.removeEventListener('scroll', _scrollHandler);
    _scrollHandler = null;
  }
}

function renderFavorites(): void {
  hideOfflineOverlay();
  const grid = document.getElementById('radio-card-grid');
  if (!grid) return;
  grid.className = _viewMode === 'compact' ? 'track-card-grid' : 'artist-grid';
  if (!_favorites.length) {
    grid.innerHTML = '<div style="grid-column:1/-1; padding:40px; text-align:center; color:var(--text-muted);"><i class="fas fa-heart" style="font-size:calc(24px + var(--font-offset)); opacity:0.3; margin-bottom:12px; display:block;"></i>Browse for some stations and heart them to add them here.</div>';
    return;
  }
  grid.innerHTML = '';
  for (const s of _favorites) {
    grid.appendChild(buildStationCard(s, true));
  }
}

function buildStationCard(station: any): HTMLElement {
  const favicon = station.favicon || '';
  const name = station.name || station.station_name || 'Unknown';
  const url = station.url || station.url_resolved || '';
  const country = station.country || '';
  const bitrate = station.bitrate || 0;
  const genre = station.tags || '';
  const codec = station.codec || '';
  const id = station.stationuuid || url || name;
  const song = station.current_song || '';

  const isFavorited = _favorites.some((f: any) => (f.stationuuid || f.url || f.name) === id);

  const card = document.createElement('div');
  card.dataset.url = url;
  card.dataset.name = name;
  if (favicon) card.dataset.favicon = favicon;

  const coverHtml = favicon
    ? `<img data-favicon="" alt="" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'" style="display:none;"><i class="fas fa-radio"></i>`
    : `<i class="fas fa-radio"></i>`;

  const metaParts = [country, bitrate ? `${bitrate}kbps` : '', codec].filter(Boolean);
  const metaStr = metaParts.join(' · ');
  const genreLabel = genre.split(',')[0].trim();

  if (_viewMode === 'compact') {
    card.className = 'track-card';
    card.innerHTML = `
      <div class="tc-cover">
        ${coverHtml}
        <div class="play-overlay"><i class="fas fa-play" style="margin-left:2px;"></i></div>
      </div>
      <div class="tc-info">
        <div class="tc-title-row">
          <span class="tc-row-left tc-title">${escHtml(name)}</span>
          <span class="tc-row-right tc-hearts">
            <span class="heart-icon ${isFavorited ? 'active' : ''}" data-fav="1" title="${isFavorited ? 'Remove' : 'Save'}"><i class="fas fa-heart"></i></span>
          </span>
        </div>
        <div class="tc-artist-row"><span class="tc-row-left">${song ? escHtml(song) : '&nbsp;'}</span></div>
        <div class="tc-meta-row">
          <span class="tc-row-left">${metaStr ? escHtml(metaStr) : ''}</span>
          <span class="tc-row-right">${genreLabel ? escHtml(genreLabel) : ''}</span>
        </div>
      </div>
    `;
  } else {
    card.className = 'station-card';
    card.innerHTML = `
      <div class="station-card-cover" style="position:relative;">
        ${coverHtml}
        <div class="play-overlay"><i class="fas fa-play" style="margin-left:2px;"></i></div>
        <span class="heart-icon ${isFavorited ? 'active' : ''}" data-fav="1" title="${isFavorited ? 'Remove' : 'Save'}" style="position:absolute; top:6px; right:6px; z-index:1; font-size:10px; line-height:1;"><i class="fas fa-heart"></i></span>
      </div>
      <div class="station-card-info">
        <div class="station-card-name" title="${escHtml(name)}">${escHtml(name)}</div>
        ${song ? `<div class="station-card-now">${escHtml(song)}</div>` : ''}
        <div class="station-card-meta">${metaStr ? escHtml(metaStr) : ''}${metaStr && genreLabel ? ' · ' : ''}${genreLabel ? escHtml(genreLabel) : ''}</div>
      </div>
    `;
  }

  if (_isPlaying && card.dataset.url === (window as any)._radioPlayingUrl) {
    card.classList.add('selected');
  }

  card.querySelector('.play-overlay')?.addEventListener('click', (e) => {
    e.stopPropagation();
    playStation(card);
  });
  card.addEventListener('click', () => playStation(card));
  card.querySelector('.heart-icon')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFavorite(station, card);
  });

  // Favicons come only from the LOCAL cache (never the remote URL, so they're
  // downloaded once). Defer resolution off the render path - cards paint with
  // the placeholder immediately and icons swap in from the queue.
  if (favicon) {
    const imgEl = card.querySelector<HTMLElement>('img[data-favicon]');
    if (imgEl) imgEl.dataset.favicon = favicon;
    enqueueFavicon(favicon);
  }

  return card;
}

async function playStation(card: HTMLElement): Promise<void> {
  const url = card.dataset.url;
  const name = card.dataset.name;
  if (!url) return;

  // Fresh probe before playing (blur + retries on failure) so we immediately
  // know the internet is out before attempting playback.
  const reachable = await probeOrRetry(true);
  if (!reachable) return;
  hideOfflineOverlay();

  // Stop the audiobook (JS state) so the global player bar and now-playing
  // panel switch to radio - mirrors playItem's behavior for music.
  const { stopAudiobook } = await import('../player/audiobook-queue-actions.ts');
  await stopAudiobook();
  const ok = await bridge.playRadioStation(url, name);
  if (ok) {
    _isPlaying = true;
    _isRadioPaused = false;
    _currentStationFavicon = '';
    _currentStationUrl = url;
    const station = _stations.find(s => (s.url || s.url_resolved) === url) || _favorites.find(s => (s.url || s.url_resolved) === url);
    if (station && station.favicon) _currentStationFavicon = station.favicon;
    (window as any)._radioPlayingUrl = url;
    document.querySelectorAll('.track-card.selected').forEach(c => c.classList.remove('selected'));
    card.classList.add('selected');
    updateCardPlayingState();
    showRadioPanel(name, url);
    document.body.classList.add('radio-active');
    updatePlayerPauseState();
    updateHeartIcon();
    import('./visualizer.ts').then(m => {
      bridge.getHttpPort().then((port: number) => {
        if (port) m.loadVisualizerRadio(url, port);
      });
    });
  }
}

function updateCardPlayingState(): void {
  document.querySelectorAll('.track-card').forEach(c => {
    c.classList.toggle('selected', _isPlaying && c.dataset.url === (window as any)._radioPlayingUrl);
  });
}

function updatePlayerPauseState(): void {
  const playIcon = document.querySelector('#gpb-play-pause i');
  if (playIcon) {
    playIcon.className = _isRadioPaused ? 'fas fa-play' : 'fas fa-pause';
  }
}

export function toggleRadio(): void {
  if (!_isPlaying) return;
  if (_isRadioPaused) {
    bridge.resumeRadio();
  } else {
    bridge.pauseRadio();
  }
}

function showRadioPanel(stationName: string, stationUrl: string): void {
  // The radio panel is an absolute overlay inside the now-playing panel (like
  // the audiobook panel), covering it - the underlying queue is left untouched.
  const rp = document.getElementById('radio-panel');
  if (rp) {
    rp.style.display = 'flex';
    rp.style.opacity = '0';
    requestAnimationFrame(() => {
      rp.style.transition = 'opacity 0.3s ease';
      rp.style.opacity = '1';
    });
    const nameEl = document.getElementById('radio-panel-name');
    if (nameEl) nameEl.textContent = stationName;
  }
  updatePanelIcon();
  // Hide the lyrics panel while radio covers the now-playing panel
  import('./lyrics-overlay.ts').then(m => m.hideLyricsForAuxMode());
}

function updatePanelIcon(): void {
  const iconImg = document.getElementById('radio-panel-icon-img') as HTMLImageElement | null;
  const iconPh = document.querySelector('#radio-panel-icon > i');
  if (!iconImg) return;
  if (_currentStationFavicon) {
    iconImg.src = _currentStationFavicon;
    iconImg.style.display = '';
    if (iconPh) iconPh.style.display = 'none';
    iconImg.onerror = () => {
      iconImg.style.display = 'none';
      if (iconPh) iconPh.style.display = '';
    };
  } else {
    iconImg.style.display = 'none';
    if (iconPh) iconPh.style.display = '';
  }
}

function hideRadioPanel(): void {
  const rp = document.getElementById('radio-panel');
  if (rp) {
    rp.style.transition = 'opacity 0.3s ease';
    rp.style.opacity = '0';
    setTimeout(() => { rp.style.display = 'none'; }, 300);
  }
  document.body.classList.remove('radio-active');
  restoreCoverArt();
  resetPanelIcon();
  import('./lyrics-overlay.ts').then(m => {
    m.restoreLyricsVisibility();
    m.refreshVizOverlay();
  });
}

function resetPanelIcon(): void {
  const iconImg = document.getElementById('radio-panel-icon-img') as HTMLImageElement | null;
  const iconPh = document.querySelector('#radio-panel-icon > i');
  if (iconImg) {
    iconImg.style.display = 'none';
    iconImg.src = '';
  }
  if (iconPh) iconPh.style.display = '';
}

function restoreCoverArt(): void {
  const coverPh = document.querySelector<HTMLElement>('.gpb-cover .-gpb-cover-placeholder');
  const coverImg = document.querySelector<HTMLImageElement>('.gpb-cover .-gpb-cover-img');
  if (coverPh) {
    coverPh.className = '-gpb-cover-placeholder album-icon';
    coverPh.style.color = '';
    coverPh.style.display = '';
  }
  if (coverImg) {
    coverImg.style.display = 'none';
    coverImg.dataset.faviconUrl = '';
    coverImg.onerror = null;
  }
}

export function isCurrentStationFavorited(): boolean {
  if (!_isPlaying || !_currentStationUrl) return false;
  return _favorites.some((f: any) => {
    const fid = f.stationuuid || f.url || f.url_resolved || f.name;
    return fid === _currentStationUrl || f.url === _currentStationUrl || f.url_resolved === _currentStationUrl;
  });
}

export function toggleCurrentStationFavorite(): void {
  if (!_isPlaying || !_currentStationUrl) return;
  const station = _stations.find(s => (s.url || s.url_resolved) === _currentStationUrl) || _favorites.find(s => (s.url || s.url_resolved) === _currentStationUrl);
  if (!station) return;
  const id = station.stationuuid || station.url || station.url_resolved || station.name;
  const idx = _favorites.findIndex((f: any) => {
    const fid = f.stationuuid || f.url || f.url_resolved || f.name;
    return fid === id;
  });
  if (idx >= 0) {
    _favorites.splice(idx, 1);
  } else {
    _favorites.push(station);
  }
  saveFavorites();
  updateHeartIcon();
  updateFavoriteCardIcons(station, idx < 0);
}

function updateHeartIcon(): void {
  const heartIcon = document.querySelector<HTMLElement>('#gpb-heart-like');
  if (!heartIcon) return;
  if (_isPlaying && isCurrentStationFavorited()) {
    heartIcon.classList.add('active');
  } else {
    heartIcon.classList.remove('active');
  }
}

function updateFavoriteCardIcons(station: any, isFav: boolean): void {
  const id = station.stationuuid || station.url || station.url_resolved || station.name;
  document.querySelectorAll('.track-card').forEach(card => {
    const cardUrl = (card as HTMLElement).dataset.url;
    if (cardUrl === station.url || cardUrl === station.url_resolved) {
      const heart = card.querySelector('.heart-icon');
      if (heart) heart.classList.toggle('active', isFav);
    }
  });
}

function toggleFavorite(station: any, card: HTMLElement): void {
  const id = station.stationuuid || station.url || station.name;
  const idx = _favorites.findIndex((f: any) => (f.stationuuid || f.url || f.name) === id);
  if (idx >= 0) {
    _favorites.splice(idx, 1);
    card.querySelector('.heart-icon')?.classList.remove('active');
    if (_currentTab === 'favorites') {
      card.remove();
      if (!_favorites.length) {
        renderFavorites();
      }
      saveFavorites();
      return;
    }
  } else {
    _favorites.push(station);
    card.querySelector('.heart-icon')?.classList.add('active');
  }
  saveFavorites();
}

function startMetadataPolling(): void {
  if (_metadataTimer) clearInterval(_metadataTimer);
  _metadataTimer = setInterval(async () => {
    const raw = await bridge.getRadioMetadata();
    const meta = JSON.parse(raw || '{}');
    if (meta.station_name) {
      updatePlayerBar(meta);
      updateRadioPanel(meta);
    }
  }, 2000);
}

function _fmtTime(totalSec: number): string {
  const neg = totalSec < 0;
  const abs = Math.abs(totalSec);
  const m = Math.floor(abs / 60);
  const s = Math.floor(abs % 60);
  return (neg ? '-' : '') + m + ':' + (s < 10 ? '0' : '') + s;
}

function updatePlayerBar(meta: any): void {
  const title = document.getElementById('gpb-title');
  const artist = document.getElementById('gpb-artist');
  if (title) title.textContent = meta.song || meta.station_name || 'Internet Radio';
  if (artist) {
    artist.textContent = meta.artist || 'Unknown';
    artist.style.display = '';
  }
  updateRadioProgress();
  updateRadioCover();
}

function updateRadioProgress(): void {
  const time = document.getElementById('gpb-time');
  const progressFill = document.getElementById('gpb-progress-fill');
  const liveBtn = document.getElementById('gpb-radio-live');
  const liveDot = liveBtn?.querySelector('.live-dot');
  if (time) {
    time.textContent = _behindMs < 1000 ? 'LIVE' : '-' + _fmtTime(_behindMs / 1000);
  }
  if (progressFill) {
    const total = _behindMs + _positionMs;
    if (total > 0 && _positionMs <= total) {
      progressFill.style.width = (_positionMs / total * 100) + '%';
    } else {
      progressFill.style.width = '100%';
    }
  }
  if (liveDot) {
    liveDot.classList.toggle('active', _behindMs < 1000);
  }
}

function updateRadioCover(): void {
  const coverPh = document.querySelector<HTMLElement>('.gpb-cover .-gpb-cover-placeholder');
  const coverImg = document.querySelector<HTMLImageElement>('.gpb-cover .-gpb-cover-img');

  if (_currentStationFavicon && coverImg) {
    if (coverImg.dataset.faviconUrl !== _currentStationFavicon) {
      coverImg.dataset.faviconUrl = _currentStationFavicon;
      coverImg.src = _currentStationFavicon;
      coverImg.style.display = '';
      if (coverPh) coverPh.style.display = 'none';
      coverImg.onerror = () => {
        coverImg.style.display = 'none';
        if (coverPh) {
          coverPh.className = '-gpb-cover-placeholder fas fa-radio';
          coverPh.style.display = '';
          coverPh.style.color = 'var(--accent)';
        }
      };
    }
  } else {
    if (coverPh) {
      coverPh.className = '-gpb-cover-placeholder fas fa-radio';
      coverPh.style.display = '';
      coverPh.style.color = 'var(--accent)';
    }
    if (coverImg) {
      coverImg.style.display = 'none';
      coverImg.dataset.faviconUrl = '';
    }
  }
}

let _lastCoverQuery = '';
let _coverSearchPending = false;

function updateRadioPanel(meta: any): void {
  const songEl = document.getElementById('radio-panel-song');
  const artistEl = document.getElementById('radio-panel-artist');
  if (songEl) songEl.textContent = meta.song || 'Unknown';
  if (artistEl) artistEl.textContent = meta.artist || 'Unknown';

  const song = meta.song || '';
  const artist = meta.artist || '';
  if (song && !_coverSearchPending) {
    const query = `${artist} ${song}`.trim();
    if (query && query !== _lastCoverQuery && query !== 'Unknown Unknown') {
      _lastCoverQuery = query;
      searchRadioCover(query);
    }
  } else if (!song) {
    _lastCoverQuery = '';
    clearRadioCover();
  }
}

async function searchRadioCover(query: string): Promise<void> {
  const coverImg = document.getElementById('radio-panel-cover-img') as HTMLImageElement | null;
  const coverPh = document.querySelector('#radio-panel-cover > i');
  if (!coverImg) return;

  _coverSearchPending = true;
  try {
    const raw = await bridge.searchImages(query);
    const results = JSON.parse(raw || '[]');
    if (results.length && _lastCoverQuery === query) {
      coverImg.src = results[0].thumbnail || results[0].url;
      coverImg.style.display = '';
      if (coverPh) coverPh.style.display = 'none';
      coverImg.onerror = () => {
        coverImg.style.display = 'none';
        if (coverPh) coverPh.style.display = '';
      };
      // Push the full-size image to Python so the MPRIS widget can display
      // it as the radio album art.
      bridge.setRadioCover(results[0].url || results[0].thumbnail || '');
    }
  } catch {}
  _coverSearchPending = false;
}

function clearRadioCover(): void {
  const coverImg = document.getElementById('radio-panel-cover-img') as HTMLImageElement | null;
  const coverPh = document.querySelector('#radio-panel-cover > i');
  if (coverImg) {
    coverImg.style.display = 'none';
    coverImg.src = '';
    coverImg.dataset.faviconUrl = '';
  }
  if (coverPh) coverPh.style.display = '';
}

export function seekRadio(ratio: number): void {
  const total = _behindMs + _positionMs;
  if (total <= 0) return;
  const target = Math.floor(ratio * total);
  bridge.seekRadio(target);
}

/** Seek the radio stream by a relative offset (ms) from the current position. */
export function seekRadioRelative(deltaMs: number): void {
  const total = _behindMs + _positionMs;
  if (total <= 0) return;
  const target = Math.max(0, total + deltaMs);
  bridge.seekRadio(Math.floor(target));
}

export function stopRadio(): void {
  bridge.stopRadioStation();
  _isPlaying = false;
  _isRadioPaused = false;
  _currentStationFavicon = '';
  _currentStationUrl = '';
  _lastCoverQuery = '';
  _coverSearchPending = false;
  _positionMs = 0;
  _behindMs = 0;
  stopPausedCounter();
  updateCardPlayingState();
  hideRadioPanel();
  updateHeartIcon();
  clearRadioCover();
}
