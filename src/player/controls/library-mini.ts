// ── Playlist Sidebar ──
//
// Shows the current track (larger card) plus full playlist with
// history (dimmed) and upcoming items. Cursor-based, non-destructive.

import { getState, subscribe as storeSubscribe } from "../store.js";
import { subscribe as queueSubscribe, removeAt, removeStale, move, setCurrent, QueueItem, QueueState, toggleSmartDj, isSmartDjEnabled, smartDjRefill, getAllQueueIds, getQueueState, insertNextInQueue, clearQueue, addToQueue, insertAt, smartDjStart } from "../queue.js";
import * as service from "../service.js";
import * as bridge from "../../../bridge.js";
import * as config from "../../../config.js";
import { skipAutoAdvance } from "../bridge-adapter.js";
import { showContextMenu } from "../../ui/context-menu.js";
import { buildContextMenuItems } from "../../ui/album-detail.js";
import { mkQueueItem, playItem, startSmartDjAction } from "../queue-actions.ts";
import { setCustomPanelContent, clearCustomPanelContent, isCustomMode } from "../../ui/lyrics-overlay.js";
import { escHtml } from "../../ui/shared.js";

let mounted = false;
let _unsubStore: (() => void) | null = null;
let _unsubQueue: (() => void) | null = null;
let _dragFrom = -1;
let _dragTo = -1;
let _dragDropped = false;
let _dragLeftHost = false;
let _lastCurrentIdx = -1;

/** Normalize artist name for comparison - mirrors Python _normalize_artist_key */
function normalizeArtistKey(artist: string): string {
    let s = (artist || '').trim().toLowerCase();
    for (const sep of [';', ' feat. ', ' ft. ', ' featuring ', ' & ', ' vs. ', ' VS ', ' / ']) {
        const idx = s.indexOf(sep);
        if (idx !== -1) s = s.substring(0, idx);
    }
    if (s.includes(',')) {
        const idx = s.indexOf(',');
        if (idx !== -1) s = s.substring(0, idx);
    }
    for (const sep of [' \u2014 ', ' - ', '- ']) {
        const idx = s.indexOf(sep);
        if (idx !== -1) s = s.substring(0, idx);
    }
    const asIdx = s.indexOf(' as ');
    if (asIdx !== -1) s = s.substring(0, asIdx);
    return s.trim();
}

export function mountLibraryMini(): void {
  if (mounted) return;
  const host = document.getElementById("library-now-playing");
  if (!host) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", mountLibraryMini, { once: true });
    }
    return;
  }
  host.innerHTML = TEMPLATE;
  host.classList.add("library-mini-mounted");

  const queueList = host.querySelector('#lmp-queue-list')!;

  // External drop target - one-time setup on the host.
  let _pendingDragData: string | null = null;
  // Shared drop-target gate for the host. Per the HTML5 DnD spec, an element
  // becomes a valid drop target only when BOTH dragenter AND dragover call
  // preventDefault(). Binding the same logic to both events eliminates the
  // no-drop cursor flicker that occurs when the pointer crosses a child
  // element boundary (dragenter fires before dragover bubbles up).
  const onHostDragEnterOver = (e: DragEvent) => {
    e.preventDefault();
    _dragLeftHost = false;
    host.classList.add('drag-over-container');
    // Set dropEffect to match the source's effectAllowed. External drags
    // (cards/tracks) use effectAllowed='copy'; internal queue reorder uses
    // 'move'. If dropEffect doesn't match effectAllowed, Chromium computes
    // the operation as 'none' and the `drop` event never fires.
    // THIS HANDLER RUNS IN BUBBLE PHASE AFTER THE QUEUE ROW HANDLERS,
    // so it overrides their dropEffect - making external copy-drops land
    // even when the cursor is over a queue card.
    const eff = e.dataTransfer?.effectAllowed;
    if (eff === 'move') {
      e.dataTransfer!.dropEffect = 'move';
    } else {
      e.dataTransfer!.dropEffect = 'copy';
    }
    // Dragover fires ~60×/sec and is the reliable, continuous signal -
    // derive the highlight + insertion index from "which row is under the
    // cursor right now" on every tick. This avoids relying on flaky
    // dragenter/dragleave pairs that double-fire on child-element crossings
    // and leave stale or missing outlines.
    document.querySelectorAll('.lmp-queue-card.drag-over').forEach(el => el.classList.remove('drag-over'));
    const row = (e.target as HTMLElement)?.closest('.lmp-queue-card') as HTMLElement | null;
    if (row) {
      row.classList.add('drag-over');
      _dragTo = parseInt(row.dataset.index || '-1');
    } else {
      _dragTo = -1;
    }
    // Capture during dragover - getData is accessible here in Qt WebEngine
    const d = e.dataTransfer?.getData('text/plain');
    if (d) _pendingDragData = d;
  };
  host.addEventListener('dragenter', onHostDragEnterOver);
  host.addEventListener('dragover', onHostDragEnterOver);
  // dragleave is unreliable (fires on child crossings); only clear when the
  // pointer has truly left the host subtree entirely.
  host.addEventListener('dragleave', (e) => {
    if (!host.contains(e.relatedTarget as Node)) {
      _dragLeftHost = true;
      host.classList.remove('drag-over-container');
      document.querySelectorAll('.lmp-queue-card.drag-over').forEach(el => el.classList.remove('drag-over'));
    }
  });
  host.addEventListener('drop', async (e) => {
    e.preventDefault();
    _dragDropped = true;
    host.classList.remove('drag-over-container');
    document.querySelectorAll('.lmp-queue-card.drag-over').forEach(el => el.classList.remove('drag-over'));

    const cdDrag = (window as any).__ariaCdDrag as { kind?: string; items?: any[] } | null;
    if (cdDrag) {
      (window as any).__ariaCdDrag = null;
      try {
        const cd = await import('../cd-actions.ts');
        if (cdDrag.kind === 'data') cd.addCdFilesToQueue(cdDrag.items || []);
        else cd.addCdTracksToQueue(cdDrag.items || []);
      } catch (_) {}
      _dragTo = -1;
      return;
    }

    const raw = (window as any).__lastDragData as string | undefined;
    (window as any).__lastDragData = undefined;  // clear so stale data doesn't reappear
    const insertAtEnd = config.get('drag_insert_mode', 'pointer') === 'end';
    if (raw) {
      try {
        const data = JSON.parse(raw);
        if (data.file_path) {
          const item: QueueItem = mkQueueItem(data);
          if (insertAtEnd || _dragTo < 0) {
            addToQueue(item);
          } else {
            insertAt(_dragTo, item);
          }
          _dragTo = -1;
        } else if (data.songs && Array.isArray(data.songs)) {
          // Multi-song drag from selection
          const insertIdx = insertAtEnd ? getQueueState().items.length : (Math.max(0, _dragTo));
          for (let i = data.songs.length - 1; i >= 0; i--) {
            const item: QueueItem = mkQueueItem(data.songs[i]);
            insertAt(insertIdx, item);
          }
          _dragTo = -1;
        } else if (data.album) {
          showPlaylistSpinner();
          const albumJson = bridge.getSongsByAlbum(data.album);
          const json = albumJson && typeof albumJson.then === 'function' ? await albumJson : albumJson;
          const songs = JSON.parse(json || '[]');
          if (songs.length === 0) { _dragTo = -1; return; }
          const albumMode = config.get('drag_album_mode', 'end');
          if (albumMode === 'smart_dj') {
            const sorted = [...songs].sort((a: any, b: any) => (b.play_count || 0) - (a.play_count || 0));
            const seed = sorted[Math.floor(Math.random() * sorted.length)];
            skipAutoAdvance();
            const djRaw = bridge.getSmartDj(seed.id, []);
            const djJson = djRaw && typeof djRaw.then === 'function' ? await djRaw : djRaw;
            try {
              const picks = JSON.parse(djJson || '[]');
              const seedItem: QueueItem = mkQueueItem(seed);
              const pickItems: QueueItem[] = picks.map((p: any) => mkQueueItem(p));
              smartDjStart(seedItem, pickItems);
              playItem(seedItem);
            } catch (_) {}
          } else {
            const insertIdx = albumMode === 'pointer' ? Math.max(0, _dragTo) : getQueueState().items.length;
            for (let i = songs.length - 1; i >= 0; i--) {
              const item: QueueItem = mkQueueItem(songs[i]);
              insertAt(insertIdx, item);
            }
          }
          _dragTo = -1;
        } else if (data.artist) {
          showPlaylistSpinner();
          const libRaw = bridge.getLibrary();
          const libJson = libRaw && typeof libRaw.then === 'function' ? await libRaw : libRaw;
          const allSongs = JSON.parse(libJson || '[]');
          const artistSongs = allSongs.filter((s: any) => normalizeArtistKey(s.artist) === normalizeArtistKey(data.artist));
          if (artistSongs.length === 0) { _dragTo = -1; return; }

          const artistMode = config.get('drag_artist_mode', 'smart_dj');
          if (artistMode === 'pointer' || artistMode === 'end') {
              const insertIdx = artistMode === 'pointer' ? Math.max(0, _dragTo) : getQueueState().items.length;
              for (let i = artistSongs.length - 1; i >= 0; i--) {
                const item: QueueItem = mkQueueItem(artistSongs[i]);
                insertAt(insertIdx, item);
              }
            } else {
              // Smart DJ mode (default) - top 20 most played, pick one randomly as seed
              const sorted = [...artistSongs].sort((a: any, b: any) => (b.play_count || 0) - (a.play_count || 0)).slice(0, 20);
              const seed = sorted[Math.floor(Math.random() * sorted.length)];
              skipAutoAdvance();
            const djRaw = bridge.getSmartDj(seed.id, []);
            const djJson = djRaw && typeof djRaw.then === 'function' ? await djRaw : djRaw;
            try {
              const picks = JSON.parse(djJson || '[]');
              const seedItem: QueueItem = mkQueueItem(seed);
              const pickItems: QueueItem[] = picks.map((p: any) => mkQueueItem(p));
              smartDjStart(seedItem, pickItems);
              playItem(seedItem);
            } catch (_) {}
          }
          _dragTo = -1;
        }
      } catch (_) {}
    }
  });

  // Create siblings outside the scroll area BEFORE subscribes fire
  const countEl = document.createElement("div");
  countEl.id = "lmp-queue-count";
  countEl.className = "lmp-queue-count";
  host.parentNode!.insertBefore(countEl, null);

  const djLabel = document.createElement("div");
  djLabel.className = "lmp-smartdj";
  djLabel.innerHTML = '<span class="lmp-smartdj-left"><input type="checkbox" id="lmp-smartdj-check" style="cursor:pointer;"></span><span class="lmp-smartdj-center">Smart DJ</span><span id="lmp-excluded-icon" class="lmp-excluded-icon" title="Manage excluded songs" style="cursor:pointer; color:var(--text-muted); font-size:calc(11px + var(--font-offset)); opacity:0.4; justify-self:end;"><i class="fas fa-ban"></i><span id="lmp-excluded-count" style="font-size:calc(10px + var(--font-offset)); margin-left:1px;"></span></span>';
  host.parentNode!.appendChild(djLabel);

  _unsubStore = storeSubscribe(renderCurrent);
  _unsubQueue = queueSubscribe(renderQueue);
  renderCurrent(getState());

  // Update heart icons and remove stale queue items when library changes
  document.addEventListener("library-songs-changed", async () => {
    const raw = bridge.getLibrary();
    const json = (raw && typeof raw.then === 'function') ? await raw : raw;
    try {
      const songs = JSON.parse(json || '[]');
      const ratingMap = new Map<number, number>();
      const validPaths = new Set<string>();
      for (const s of songs) {
        if (s.id) ratingMap.set(s.id, s.rating ?? 0);
        if (s.file_path) validPaths.add(s.file_path);
      }
      removeStale(item => validPaths.has(item.file_path));
      const qs = getQueueState();
      for (const item of qs.items) {
        if (item.id && ratingMap.has(item.id)) {
          item.rating = ratingMap.get(item.id);
        }
      }
      renderQueue(getQueueState());
    } catch (_) {}
  });

  const check = djLabel.querySelector<HTMLInputElement>("#lmp-smartdj-check")!;
  check.addEventListener("change", () => {
    check.checked = toggleSmartDj();
    if (isSmartDjEnabled()) {
      const qs = getQueueState();
      const upcoming = qs.items.length - qs.currentIndex - 1;
      if (upcoming < 5 && qs.currentIndex >= 0 && qs.currentIndex < qs.items.length) {
        const seed = qs.items[qs.currentIndex];
        if (seed && seed.id) {
          import("../../../bridge.js").then(b => {
            const r = b.getSmartDj(seed.id!, getAllQueueIds());
            const p = r && typeof r.then === "function" ? r : Promise.resolve(r);
            p.then((raw: string) => {
              try {
                const picks = JSON.parse(raw || "[]");
                if (picks.length) {
                  smartDjRefill(picks.map((p: any) => ({
                    id: p.id, file_path: p.file_path, title: p.title || "", artist: p.artist || "", album: p.album || "", cover_art_path: p.cover_art_path || "", duration_ms: p.duration_ms || 0
                  })));
                }
              } catch (_) {}
            });
          });
        }
      }
    }
  });
  check.checked = isSmartDjEnabled();

  // ── Excluded songs icon ──
  const excludedIcon = document.getElementById('lmp-excluded-icon');
  const excludedCount = document.getElementById('lmp-excluded-count');
  function updateExcludedCount() {
    import("../../../bridge.js").then(b => {
      const raw = b.getLibrary();
      const result = raw && typeof raw.then === 'function' ? raw : Promise.resolve(raw);
      result.then((r: string) => {
        try {
          const songs = JSON.parse(r || '[]');
          const excluded = songs.filter((s: any) => s.exclude_from_smart_dj);
          if (excluded.length > 0) {
            excludedIcon!.style.opacity = '1';
            excludedCount!.textContent = String(excluded.length);
          } else {
            excludedIcon!.style.opacity = '0.4';
            excludedCount!.textContent = '';
          }
        } catch (_) {}
      });
    });
  }
  updateExcludedCount();
  document.addEventListener('library-songs-changed', updateExcludedCount);

  // Refresh excluded list if panel is open in custom mode
  document.addEventListener('smart-dj-exclude-changed', () => {
    updateExcludedCount();
    if (isCustomMode()) {
      setTimeout(() => renderExcludedList(), 100);
    }
  });

  function renderExcludedList() {
    import("../../../bridge.js").then(b => {
      const raw = b.getLibrary();
      const result = raw && typeof raw.then === 'function' ? raw : Promise.resolve(raw);
      result.then((r: string) => {
        try {
          const songs = JSON.parse(r || '[]');
          const excluded = songs.filter((s: any) => s.exclude_from_smart_dj);
          if (excluded.length === 0) {
            setCustomPanelContent('<div style="display:flex; align-items:center; justify-content:center; height:100%; padding:20px; color:var(--text-muted); font-size:calc(13px + var(--font-offset));">No songs excluded from Smart DJ</div>', 'Smart DJ Exclusion List');
          } else {
            let html = '<div style="padding:8px 12px;">';
            for (const song of excluded) {
              html += `<div class="excluded-song-row" style="display:flex; align-items:center; justify-content:space-between; padding:6px 8px; border-bottom:1px solid var(--border); font-size:calc(13px + var(--font-offset));"><span style="color:var(--text-main); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; min-width:0;">${escHtml(song.title || 'Unknown')} <span style="color:var(--text-muted);">- ${escHtml(song.artist || 'Unknown')}</span></span><button class="excluded-include-btn" data-id="${song.id}" style="padding:2px 8px; background:var(--bg-panel); border:1px solid var(--border); border-radius:4px; color:var(--accent); cursor:pointer; font-size:calc(11px + var(--font-offset)); font-family:inherit; white-space:nowrap; flex-shrink:0;">Include</button></div>`;
            }
            html += '</div>';
            setCustomPanelContent(html, 'Smart DJ Exclusion List');
            // Wire include buttons
            const panelBody = document.querySelector('#lyrics-panel .lyrics-panel-body');
            if (panelBody) {
              panelBody.querySelectorAll('.excluded-include-btn').forEach(btn => {
                btn.addEventListener('click', () => {
                  const id = parseInt(btn.getAttribute('data-id') || '0');
                  if (id) {
                    import("../../../bridge.js").then(b2 => {
                      b2.setSongExcludeSmartDj(id, false);
                      // Update queue item if present
                      const qs = getQueueState();
                      for (const qi of qs.items) {
                        if (qi.id === id) (qi as any).exclude_from_smart_dj = 0;
                      }
                      document.dispatchEvent(new Event('smart-dj-exclude-changed'));
                    });
                  }
                });
              });
            }
          }
        } catch (_) {}
      });
    });
  }

  if (excludedIcon) {
    excludedIcon.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (isCustomMode()) {
        clearCustomPanelContent();
        return;
      }
      renderExcludedList();
    });
  }

  // Wire Clear button with double-click confirm
  let _clearTimer: ReturnType<typeof setTimeout> | null = null;
  const clearBtn = host.querySelector<HTMLButtonElement>("#lmp-clear-btn")!;
  clearBtn.addEventListener("click", () => {
    if (clearBtn.classList.contains("lmp-clear-confirming")) {
      if (_clearTimer) { clearTimeout(_clearTimer); _clearTimer = null; }
      clearBtn.classList.remove("lmp-clear-confirming");
      clearBtn.textContent = "Clear";
      clearQueue();
      service.clearAll();
    } else {
      clearBtn.classList.add("lmp-clear-confirming");
      clearBtn.textContent = "Clear?";
      if (_clearTimer) clearTimeout(_clearTimer);
      _clearTimer = setTimeout(() => {
        clearBtn.classList.remove("lmp-clear-confirming");
        clearBtn.textContent = "Clear";
        _clearTimer = null;
      }, 5000);
    }
  });

  // Wire Sleep Timer button
  const sleepTimerBtn = host.querySelector<HTMLButtonElement>("#lmp-sleep-timer-btn");
  if (sleepTimerBtn) {
    sleepTimerBtn.addEventListener("click", () => {
      import("../../ui/sleep-timer-modal.ts").then(m => m.openModal());
    });
  }

  // Wire Lyrics toggle button
  const lyricsBtn = host.querySelector<HTMLButtonElement>("#lmp-lyrics-toggle");
  if (lyricsBtn) {
    import("../../ui/lyrics-overlay.ts").then((m) => {
      import("../../../bridge.js").then((br) => {
      });
      // Sync visual state with overlay visibility
      const syncBtn = () => {
        if (m.isLyricsVisible()) lyricsBtn.classList.add("active");
        else lyricsBtn.classList.remove("active");
      };
      syncBtn();
      lyricsBtn.addEventListener("click", () => {
        import("../../../bridge.js").then((br) => {
          m.setLyricsVisible(!m.isLyricsVisible());
          syncBtn();
        });
      });
      // Update button state when route changes (hide on /metadata)
      const updateVisibility = () => {
        const onMetadata = window.location.hash.startsWith("#/metadata");
        lyricsBtn.style.display = onMetadata ? "none" : "";
      };
      updateVisibility();
      window.addEventListener("hashchange", updateVisibility);
    });
  }

  // Right-click context menu on currently playing card
  const currentCard = host.querySelector('.lmp-current-card');
  if (currentCard) {
    currentCard.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const s = getState();
      const item = s.track;
      if (!item || !item.id) return;

      const menuItems: any[] = [];

      if (item.artist) {
        menuItems.push({
          label: "Go to Artist", icon: "fas fa-user", action: () => {
            window.location.hash = '/artists';
            setTimeout(() => (window as any).__selectArtist?.(item.artist), 100);
          }
        });
      }
      if (item.artist && item.album) {
        menuItems.push({
          label: "Go to Album", icon: "cd-icon", action: () => {
            (window as any)._pendingAlbumSelect = { artist: item.artist, album: item.album };
            window.location.hash = '/albums';
          }
        });
      }
      if (item.id) {
        menuItems.push({
          label: "Add to Playlist…", icon: "fas fa-list-ul", action: () => {
            import("../../ui/playlists-ui.ts").then(m => m.openAddToPlaylistModal(item));
          }
        });
      }
      menuItems.push({ separator: true });

      menuItems.push({
        label: "Start Smart DJ", icon: "fas fa-wand-magic-sparkles", action: () => {
          startSmartDjAction([item], 'clicked');
        }
      });
      menuItems.push({
        label: (item as any).exclude_from_smart_dj ? 'Include in Smart DJ' : 'Exclude from Smart DJ',
        icon: 'fas fa-wand-magic-sparkles',
        action: () => {
          const newVal = !(item as any).exclude_from_smart_dj;
          bridge.setSongExcludeSmartDj(item.id!, newVal);
          (item as any).exclude_from_smart_dj = newVal ? 1 : 0;
          document.dispatchEvent(new Event('smart-dj-exclude-changed'));
        }
      });

      menuItems.push({ separator: true });

      menuItems.push({
        label: "Like", icon: "fas fa-heart", action: () => {
          bridge.setSongRating(item.id!, item.rating === 2 ? 0 : 2);
        }
      });
      menuItems.push({
        label: "Dislike", icon: "fas fa-heart-crack", action: () => {
          bridge.setSongRating(item.id!, item.rating === 1 ? 0 : 1);
        }
      });

      menuItems.push({ separator: true });

      menuItems.push({
        label: "Edit Lyrics", icon: "fas fa-microphone", action: () => {
          window.location.hash = '#/editor?song=' + item.id;
        }
      });
      menuItems.push({
        label: "Edit Metadata", icon: "fas fa-tags", action: () => {
          window.location.hash = '#/metadata?song=' + item.id;
        }
      });
      menuItems.push({
        label: "Open File Location", icon: "fas fa-folder-open", action: () => {
          const fp = (item as any).file_path || (item as any).path;
          if (fp) bridge.revealInFileManager(fp);
        }
      });

      showContextMenu(menuItems, e.clientX, e.clientY);
    });
  }

  mounted = true;
}

export function unmountLibraryMini(): void {
  if (!mounted) return;
  if (_unsubStore) _unsubStore();
  if (_unsubQueue) _unsubQueue();
  _unsubStore = null;
  _unsubQueue = null;
  mounted = false;
}

function renderCurrent(s: ReturnType<typeof getState>): void {
  const host = document.getElementById("library-now-playing");
  if (!host) return;
  const t = s.track;
  const card = host.querySelector<HTMLElement>("#lmp-current")!;
  const cover = card.querySelector<HTMLElement>(".lmp-cover")!;
  const img = card.querySelector<HTMLImageElement>(".lmp-cover-img")!;
  const title = card.querySelector<HTMLElement>(".lmp-card-title")!;
  const artist = card.querySelector<HTMLElement>(".lmp-card-artist")!;
  const time = card.querySelector<HTMLElement>(".lmp-card-time")!;

  if (t) {
    if (t.artPath && t.artPath !== 'not-found') {
      const src = t.artPath.startsWith("/") ? "/local" + encodeURI(t.artPath) : "/local/" + encodeURI(t.artPath);
      img.src = src;
      img.style.display = "";
      card.querySelector<HTMLElement>(".lmp-cover-icon")!.style.display = "none";
    } else {
      img.style.display = "none";
      card.querySelector<HTMLElement>(".lmp-cover-icon")!.style.display = "";
    }
    title.textContent = t.title || "(untitled)";
    title.classList.remove("lmp-card-title-muted");
    artist.textContent = t.artist || "Unknown Artist";
    artist.classList.remove("lmp-card-artist-muted");
    time.textContent = fmt(s.positionMs);
    card.style.display = "";
  } else {
    img.style.display = "none";
    card.querySelector<HTMLElement>(".lmp-cover-icon")!.style.display = "";
    title.textContent = "No song loaded";
    title.classList.add("lmp-card-title-muted");
    artist.textContent = "";
    artist.classList.add("lmp-card-artist-muted");
    time.textContent = "0:00";
    card.style.display = "";
  }
}

function renderQueue(state: QueueState): void {
  const host = document.getElementById("library-now-playing");
  if (!host) return;
  const check = host.querySelector<HTMLInputElement>("#lmp-smartdj-check");
  if (check) {
    const smartDjState = isSmartDjEnabled();
    check.checked = smartDjState;
  }
  const list = host.querySelector("#lmp-queue-list")!;
  const empty = host.querySelector("#lmp-empty")!;
  const count = document.getElementById("lmp-queue-count")!;

  if (!state.items.length) {
    list.innerHTML = "";
    empty.style.display = "";
    count.textContent = "";
    if (getState().track) {
      service.clearAll();
    }
    return;
  }
  empty.style.display = "none";
  const upcoming = state.items.length - state.currentIndex - 1;
  count.textContent = upcoming > 0 ? `${upcoming} upcoming` : "";

  list.innerHTML = "";
  for (let i = 0; i < state.items.length; i++) {
    const item = state.items[i];
    const isCurrent = i === state.currentIndex;
    const inHistory = i < state.currentIndex;
    const src = item.cover_art_path && item.cover_art_path !== 'not-found'
      ? (item.cover_art_path.startsWith("/") ? "/local" + encodeURI(item.cover_art_path) : "/local/" + encodeURI(item.cover_art_path))
      : "";

    const row = document.createElement("div");
    row.className = "lmp-queue-card" +
      (isCurrent ? " lmp-current" : "") +
      (inHistory ? " lmp-history" : "");
    row.dataset.index = String(i);

    if (!isCurrent) {
      row.draggable = true;
    }

    row.innerHTML = `
      <div class="lmp-cover lmp-cover-sm">
        ${src ? `<img class="lmp-cover-img" src="${src}">` : `<i class="album-icon lmp-cover-icon"></i>`}
        ${!isCurrent && !inHistory ? `<div class="lmp-cover-play"><i class="fas fa-play"></i></div>` : ""}
      </div>
      <div class="lmp-card-meta">
        <div class="lmp-card-title">${esc(item.title)}</div>
        <div class="lmp-card-artist-row">
          <span class="lmp-card-artist">${esc(item.artist)}</span>
          <div class="lmp-card-right">
            <span class="lmp-card-hearts">
              <span class="heart-icon lmp-heart${item.rating === 2 ? ' active' : ''}" data-rating="2" title="Like"><i class="fas fa-heart"></i></span>
              <span class="heart-icon lmp-heart${item.rating === 1 ? ' active' : ''}" data-rating="1" title="Dislike"><i class="fas fa-heart-crack"></i></span>
            </span>
            <span class="lmp-card-duration">${fmt(item.duration_ms || 0)}</span>
          </div>
        </div>
      </div>
      <div class="lmp-remove" title="Remove from queue"><i class="fas fa-trash"></i></div>
    `;

    // Remove button (all items including currently playing)
    row.querySelector<HTMLElement>(".lmp-remove")!.addEventListener("click", (e) => {
      e.stopPropagation();
      if (isCurrent) {
        removeAt(i);
        const qs = getQueueState();
        if (qs.items.length > 0 && qs.currentIndex >= 0 && qs.currentIndex < qs.items.length) {
          const nextItem = qs.items[qs.currentIndex];
          if (nextItem) {
            service.updateTrackMeta(nextItem.artist, nextItem.album);
            service.updateTrackArt(nextItem.cover_art_path);
            service.loadTrack(nextItem.file_path);
            service.play();
          }
        } else {
          service.stop();
        }
      } else {
        removeAt(i);
      }
    });

    // Like/dislike heart buttons
    row.querySelectorAll<HTMLElement>(".lmp-heart").forEach(heart => {
      heart.addEventListener("click", (e) => {
        e.stopPropagation();
        const rating = parseInt(heart.dataset.rating || "0", 10) as 1 | 2;
        if (!item.id) return;
        const newRating = item.rating === rating ? 0 : rating;
        bridge.setSongRating(item.id, newRating);
        item.rating = newRating;
        const likeBtn = row.querySelector('.lmp-heart[data-rating="2"]');
        const dislikeBtn = row.querySelector('.lmp-heart[data-rating="1"]');
        if (likeBtn) likeBtn.classList.toggle("active", newRating === 2);
        if (dislikeBtn) dislikeBtn.classList.toggle("active", newRating === 1);
        document.dispatchEvent(new Event("library-songs-changed"));

        // If just disliked, skip if playing or remove from queue
        if (rating === 1 && newRating === 1) {
          if (isCurrent) {
            skipAutoAdvance();
            removeAt(i);
            const qs = getQueueState();
            const nextItem = qs.currentIndex >= 0 && qs.currentIndex < qs.items.length
              ? qs.items[qs.currentIndex] : null;
            if (nextItem) {
              service.updateTrackMeta(nextItem.artist, nextItem.album);
              service.updateTrackArt(nextItem.cover_art_path);
              service.loadTrack(nextItem.file_path);
              service.play();
            } else {
              service.stop();
            }
          } else {
            removeAt(i);
          }
        }
      });
    });

    if (!isCurrent) {
      // Drag events
      row.addEventListener("dragstart", (e) => {
        _dragFrom = parseInt(row.dataset.index!);
        _dragDropped = false;
        _dragLeftHost = false;
        row.classList.add("lmp-dragging");
        e.dataTransfer!.effectAllowed = "move";
      });
      row.addEventListener("dragend", () => {
        row.classList.remove("lmp-dragging");
        document.querySelectorAll(".lmp-queue-card.drag-over").forEach(el => el.classList.remove("drag-over"));
        if (_dragFrom >= 0 && !_dragDropped && _dragLeftHost) {
          removeAt(_dragFrom);
        } else if (_dragFrom >= 0 && _dragTo >= 0 && _dragFrom !== _dragTo) {
          move(_dragFrom, _dragTo);
        }
        _dragFrom = -1;
        _dragTo = -1;
        _dragDropped = false;
        _dragLeftHost = false;
      });
      // Shared drop-target gate for each row, bound to both dragenter and
      // dragover so entering the row (or any of its child elements) registers
      // the drop target immediately instead of flickering the no-drop cursor
      // until the next dragover tick. The host handler (bubble phase) is the
      // single source of truth for the highlight + insertion index; these
      // row handlers only fulfill the spec's preventDefault()/dropEffect
      // gate so Qt WebEngine keeps the drop zone eligible per-row.
      const onRowDragEnterOver = (e: DragEvent) => {
        e.preventDefault();
        const eff = e.dataTransfer!.effectAllowed;
        e.dataTransfer!.dropEffect = (eff === "move") ? "move" : "copy";
      };
      row.addEventListener("dragenter", onRowDragEnterOver);
      row.addEventListener("dragover", onRowDragEnterOver);
      row.addEventListener("drop", (e) => e.preventDefault());
    }

    // Click cover to play (queue items only)
    if (!isCurrent) {
      const coverEl = row.querySelector<HTMLElement>(".lmp-cover-sm")!;
      coverEl.addEventListener("click", (e) => {
        e.stopPropagation();
        const item = setCurrent(i);
        if (item) {
          service.updateTrackMeta(item.artist, item.album);
          service.updateTrackArt(item.cover_art_path);
          service.loadTrack(item.file_path);
          service.play();
        }
      });
    }

    // Right-click context menu
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      // Build a custom context menu for queue items
      const menuItems: any[] = [];

      // Go to Artist / Go to Album
      if (item.artist) {
        menuItems.push({
          label: "Go to Artist", icon: "fas fa-user", action: () => {
            window.location.hash = '/artists';
            setTimeout(() => (window as any).__selectArtist?.(item.artist), 100);
          }
        });
      }
      if (item.artist && item.album) {
        menuItems.push({
          label: "Go to Album", icon: "cd-icon", action: () => {
            (window as any)._pendingAlbumSelect = { artist: item.artist, album: item.album };
            window.location.hash = '/albums';
          }
        });
      }
      if (item.id) {
        menuItems.push({
          label: "Add to Playlist…", icon: "fas fa-list-ul", action: () => {
            import("../../ui/playlists-ui.ts").then(m => m.openAddToPlaylistModal(item));
          }
        });
      }
      menuItems.push({ separator: true });

      // Start Smart DJ
      menuItems.push({
        label: "Start Smart DJ", icon: "fas fa-wand-magic-sparkles", action: () => {
          startSmartDjAction([item], 'clicked');
        }
      });

      // Exclude from Smart DJ
      menuItems.push({
        label: (item as any).exclude_from_smart_dj ? 'Include in Smart DJ' : 'Exclude from Smart DJ',
        icon: 'fas fa-wand-magic-sparkles',
        action: () => {
          const newVal = !(item as any).exclude_from_smart_dj;
          bridge.setSongExcludeSmartDj(item.id!, newVal);
          (item as any).exclude_from_smart_dj = newVal ? 1 : 0;
          document.dispatchEvent(new Event('smart-dj-exclude-changed'));
        }
      });

      menuItems.push({ separator: true });

      // Like / Dislike
      menuItems.push({
        label: "Like", icon: "fas fa-heart", action: () => {
          bridge.setSongRating(item.id!, item.rating === 2 ? 0 : 2);
        }
      });
      menuItems.push({
        label: "Dislike", icon: "fas fa-heart-crack", action: () => {
          bridge.setSongRating(item.id!, item.rating === 1 ? 0 : 1);
        }
      });

      menuItems.push({ separator: true });

      // Edit Lyrics / Edit Metadata
      menuItems.push({
        label: "Edit Lyrics", icon: "fas fa-microphone", action: () => {
          window.location.hash = '#/editor?song=' + item.id;
        }
      });
      menuItems.push({
        label: "Edit Metadata", icon: "fas fa-tags", action: () => {
          window.location.hash = '#/metadata?song=' + item.id;
        }
      });
      menuItems.push({
        label: "Open File Location", icon: "fas fa-folder-open", action: () => {
          const fp = (item as any).file_path || (item as any).path;
          if (fp) bridge.revealInFileManager(fp);
        }
      });

      // Remove from Queue at the bottom
      menuItems.push({ separator: true });
      menuItems.push({ label: "Remove from Queue", icon: "fas fa-times", action: () => removeAt(i) });

      showContextMenu(menuItems, e.clientX, e.clientY);
    });

    list.appendChild(row);
  }

  // Auto-scroll to current item if it changed
  if (state.currentIndex !== _lastCurrentIdx && state.currentIndex >= 0) {
    _lastCurrentIdx = state.currentIndex;
    setTimeout(() => {
      const cur = list.querySelector(".lmp-current") as HTMLElement;
      if (!cur) return;
      // The #lmp-current sticky card is pinned at the top of the scroll
      // container. We want the current queue card to slide up behind the
      // sticky card so that its bottom edge aligns with the sticky card's
      // bottom edge, hiding the current card completely. The next song in
      // the queue will then be fully visible right at the bottom of the
      // sticky card.
      const stickyCard = document.getElementById('lmp-current');
      if (!stickyCard) return;
      const container = (list.closest('#library-now-playing') as HTMLElement | null)
        || (list.parentElement as HTMLElement | null);
      if (!container) return;
      const curBottom = cur.getBoundingClientRect().bottom;
      const stickyBottom = stickyCard.getBoundingClientRect().bottom;
      const target = container.scrollTop + (curBottom - stickyBottom);
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      container.scrollTo({ top: Math.max(0, Math.min(target, maxScroll)), behavior: 'smooth' });
    }, 100);
  }
}

function fmt(ms: number): string {
  if (!ms) return "--:--";
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function esc(s: string): string {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}

let _spinnerShowTime = 0;
const SPINNER_MIN_MS = 300;

/** Show a spinner overlay on the playlist sidebar */
export function showPlaylistSpinner(): void {
  _spinnerShowTime = Date.now();
  const el = document.getElementById('lmp-spinner');
  if (el) el.style.display = 'flex';
  // Safety: auto-hide after 30s if never explicitly hidden
  setTimeout(() => {
    const el = document.getElementById('lmp-spinner');
    if (el && el.style.display === 'flex') el.style.display = 'none';
  }, 30000);
}

/** Hide the spinner overlay on the playlist sidebar (respects minimum display time) */
export function hidePlaylistSpinner(): void {
  const elapsed = Date.now() - _spinnerShowTime;
  const delay = Math.max(0, SPINNER_MIN_MS - elapsed);
  setTimeout(() => {
    const el = document.getElementById('lmp-spinner');
    if (el) el.style.display = 'none';
  }, delay);
}

const TEMPLATE = `
  <div id="lmp-current" class="lmp-current-card">
    <div class="lmp-header-row">
      <span class="lmp-header-title">Queue</span>
      <div class="lmp-header-actions">
        <button id="lmp-sleep-timer-btn" class="lmp-icon-btn" title="Sleep Timer"><i class="fas fa-clock" style="font-size:13px;"></i></button>
        <button id="lmp-lyrics-toggle" class="lmp-icon-btn" title="Toggle Lyrics"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" style="width:14px;height:14px"><path d="M217.144 182.764 12.287 424.418c-17.482 20.622-16.145 53.137 2.972 72.254 19.117 19.116 51.712 20.551 72.434 3.185L331.484 295.55z" fill="currentColor" opacity="0.8"/><path d="M217.144 182.764c8.149 25.448 22.316 49.386 42.511 69.581 20.788 20.788 45.544 35.183 71.828 43.206l48.721-40.83-121.249-121.277z" fill="currentColor" opacity="0.5"/><circle cx="382.254" cy="129.746" r="129.745" fill="currentColor"/></svg></button>
        <button id="lmp-clear-btn" class="lmp-clear-btn" title="Clear all songs from the queue">Clear</button>
      </div>
    </div>
    <div class="lmp-card-meta">
      <div class="lmp-cover lmp-cover-lg">
        <i class="album-icon lmp-cover-icon"></i>
        <img class="lmp-cover-img" src="" style="display:none;">
      </div>
      <div class="lmp-card-meta-text">
        <div class="lmp-card-title"></div>
        <div class="lmp-card-artist-row">
          <span class="lmp-card-artist"></span>
          <span class="lmp-card-time"></span>
        </div>
      </div>
    </div>
  </div>
  <div id="lmp-empty" class="lmp-empty">Queue is empty. Drag tracks, artists, or albums here</div>
  <div id="lmp-queue-list"></div>
  <div id="lmp-spinner" style="display:none; position:absolute; inset:0; background:rgba(0,0,0,0.4); z-index:10; flex-direction:column; align-items:center; justify-content:center; gap:8px;">
    <div style="width:28px; height:28px; border:3px solid var(--border); border-top-color:var(--accent); border-radius:50%; animation:lmp-spin 0.8s linear infinite;"></div>
    <span style="font-size:calc(12px + var(--font-offset)); color:var(--text-main);">Adding songs…</span>
  </div>
`;
