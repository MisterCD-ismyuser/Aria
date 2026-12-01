// ── Burn library browser ──
//
// Contained Tracks / Artists / Albums / Playlists browser used by the Burn tab.

import * as bridge from "../../bridge.js";
import * as config from "../../config.js";
import { VirtualGrid } from "./virtual-grid.ts";
import { primaryArtistName } from "./artist-names.ts";

export interface BurnLibrary {
  songs: any[];
  artists: any[];
  albums: any[];
  playlists: any[];
}

type BurnView = "tracks" | "artists" | "albums" | "playlists";

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c] as string));
}

function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

async function readJson(value: any, fallback: any): Promise<any> {
  try {
    if (value && typeof value.then === "function") value = await value;
    return typeof value === "string" ? JSON.parse(value || "null") : value;
  } catch (_) {
    return fallback;
  }
}

export async function loadBurnLibrary(): Promise<BurnLibrary> {
  const started = performance.now();
  const [songs, artists, albums, playlists] = await Promise.all([
    readJson(bridge.getLibrary(), []),
    readJson(bridge.getArtists(), []),
    readJson(bridge.getAllAlbums(), []),
    readJson(bridge.getPlaylists(), []),
  ]);
  console.log('[aria-player][BurnBrowser] loaded', {
    songs: Array.isArray(songs) ? songs.length : 0,
    artists: Array.isArray(artists) ? artists.length : 0,
    albums: Array.isArray(albums) ? albums.length : 0,
    playlists: Array.isArray(playlists) ? playlists.length : 0,
    ms: Math.round(performance.now() - started),
  });
  return {
    songs: Array.isArray(songs) ? songs : [],
    artists: Array.isArray(artists) ? artists : [],
    albums: Array.isArray(albums) ? albums : [],
    playlists: Array.isArray(playlists) ? playlists : [],
  };
}

function setDragPayload(event: DragEvent, payload: any): void {
  const json = JSON.stringify(payload);
  event.dataTransfer?.setData("application/aria-burn", json);
  event.dataTransfer?.setData("text/plain", json);
  (window as any).__lastBurnDrag = json;
  if (event.dataTransfer) event.dataTransfer.effectAllowed = "copy";
}

function coverHTML(path: string, iconClass = "album-icon"): string {
  const src = path && path !== "not-found"
    ? (path.startsWith("/") ? "/local" + encodeURI(path) : "/local/" + encodeURI(path))
    : "";
  return src
    ? `<img src="${src}" style="width:100%;height:100%;object-fit:cover;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><i class="${iconClass}" style="display:none;"></i>`
    : `<i class="${iconClass}"></i>`;
}

function trackCardHTML(song: any): string {
  const genre = String(song.genre || "");
  const year = song.year ? String(song.year) : "";
  const bpm = song.bpm ? `${Math.round(Number(song.bpm))} BPM` : "";
  const key = String(song.key || "");
  const plays = Number(song.play_count) || 0;
  const album = String(song.album || "");
  const artistAlbum = [song.artist || "", album].filter(Boolean).join(" - ");
  const yearTags = [year, bpm, key].filter(Boolean).join(" · ");
  const genreHtml = genre
    ? genre.split(",").filter((g) => g.trim()).map((g) => `<span>${esc(g.trim())}</span>`).join(", ")
    : "";
  return `
    <div class="tc-cover">${coverHTML(String(song.cover_art_path || ""))}</div>
    <div class="tc-info">
      <div class="tc-title-row">
        <span class="tc-row-left tc-title">${esc(song.title || "Unknown")}</span>
        <span class="tc-row-right tc-hearts">
          <span class="heart-icon ${song.rating === 2 ? "active" : ""}" data-rating="2" title="Like"><i class="fas fa-heart"></i></span>
          <span class="heart-icon ${song.rating === 1 ? "active" : ""}" data-rating="1" title="Dislike"><i class="fas fa-heart-crack"></i></span>
        </span>
      </div>
      ${artistAlbum ? `<div class="tc-artist-row"><span class="tc-row-left">${esc(song.artist || "")}${album ? ` - ${esc(album)}` : ""}</span>${plays ? `<span class="tc-row-right">${plays} play${plays !== 1 ? "s" : ""}</span>` : ""}</div>` : ""}
      <div class="tc-meta-row"><span class="tc-row-left">${genreHtml}${yearTags ? (genreHtml ? " · " : "") + esc(yearTags) : ""}</span><span class="tc-row-right">${fmtDuration(song.duration_ms)}</span></div>
    </div>`;
}

export function mountBurnBrowser(
  host: HTMLElement,
  data: BurnLibrary,
): { setView: (view: BurnView) => void; destroy: () => void } {
  const scrollbarAlignEl = document.getElementById("library-content");
  let view: BurnView = "tracks";
  let grid: VirtualGrid | null = null;
  let suppressArtistClick = false;
  host.innerHTML = `
    <div class="cd-burn-browser">
      <div class="cd-burn-browser-head">
        <div class="cd-tabs cd-burn-view-tabs" role="tablist" aria-label="Browse library">
          <button class="cd-tab active" data-burn-view="tracks" role="tab">Tracks</button>
          <button class="cd-tab" data-burn-view="artists" role="tab">Artists</button>
          <button class="cd-tab" data-burn-view="albums" role="tab">Albums</button>
          <button class="cd-tab" data-burn-view="playlists" role="tab">Playlists</button>
        </div>
        <div class="library-search-bar" style="width:260px;"><i class="fas fa-search"></i><input id="cd-burn-browser-search" type="text" placeholder="Search library..."></div>
      </div>
      <div id="cd-burn-browser-content" class="cd-burn-browser-content"></div>
    </div>`;
  const content = host.querySelector<HTMLElement>("#cd-burn-browser-content")!;
  const search = host.querySelector<HTMLInputElement>("#cd-burn-browser-search")!;

  const query = (): string => search.value.trim().toLowerCase();

  const matches = (text: string): boolean => !query() || text.toLowerCase().includes(query());

  const COMPACT_WIDTHS = [0, 200, 260, 400];
  const COMPACT_MAX_WIDTHS = [0, 260, 340, 520];
  const trackTemplate = (host: HTMLElement): string => {
    const size = parseInt(String(config.get("card_size", 2)), 10) || 2;
    const minW = COMPACT_WIDTHS[size] || 260;
    const maxW = COMPACT_MAX_WIDTHS[size] || 340;
    const gap = 6;
    const style = getComputedStyle(host);
    // Measure the browser column, not the grid itself. Once the grid has
    // fixed-pixel tracks it can keep its old intrinsic width while shrinking,
    // which made cards resize when growing but stick when narrowing.
    const parent = host.parentElement;
    const baseWidth = parent?.clientWidth || host.clientWidth;
    const avail = baseWidth
      - (parseFloat(style.paddingLeft) || 0)
      - (parseFloat(style.paddingRight) || 0);
    if (!avail) return "1fr";
    const cols = Math.max(1, Math.floor((avail + gap) / (minW + gap)));
    const raw = (avail - (cols - 1) * gap) / cols;
    const cardW = Math.min(maxW, Math.max(minW, Math.round(raw)));
    return `repeat(${cols}, ${cardW}px)`;
  };

  const updateTrackTemplate = (): void => {
    if (view !== "tracks") return;
    const next = trackTemplate(content);
    if (content.style.gridTemplateColumns === next) return;
    content.style.gridTemplateColumns = next;
    grid?.refresh();
  };

  const setViewButtons = (): void => {
    host.querySelectorAll<HTMLElement>("[data-burn-view]").forEach((el) => {
      el.classList.toggle("active", el.dataset.burnView === view);
    });
  };

  const destroyGrid = (): void => {
    grid?.destroy();
    grid = null;
    content.innerHTML = "";
  };

  const renderTracks = (): void => {
    console.log('[aria-player][BurnBrowser] render tracks');
    content.style.display = "grid";
    content.style.gap = "6px";
    content.style.padding = "0 4px 4px";
    content.style.gridTemplateColumns = trackTemplate(content);
    const songs = data.songs.filter((song) =>
      matches(`${song.title || ""} ${song.artist || ""} ${song.album || ""}`));
    grid = new VirtualGrid({
      scroller: content,
      content,
      scrollbarAlignEl,
      gap: 6,
      overscan: 8,
      estimateRowHeight: () => 86,
      renderRow: (row, start, end) => {
        for (let i = start; i < end; i++) {
          const song = songs[i];
          if (!song) continue;
          const card = document.createElement("div");
          card.className = "track-card cd-burn-library-card";
          card.draggable = true;
          card.title = "Drag to burn list";
          card.innerHTML = trackCardHTML(song);
          card.querySelectorAll<HTMLElement>(".heart-icon").forEach((icon) => {
            icon.addEventListener("click", (event) => {
              event.stopPropagation();
              const rating = Number(icon.dataset.rating);
              song.rating = song.rating === rating ? 0 : rating;
              bridge.setSongRating(Number(song.id) || 0, song.rating);
              card.querySelectorAll<HTMLElement>(".heart-icon").forEach((heart) => {
                heart.classList.toggle("active", song.rating === Number(heart.dataset.rating));
              });
            });
          });
          card.addEventListener("dragstart", (event) => {
            setDragPayload(event, { kind: "song", song });
          });
          row.appendChild(card);
        }
      },
    });
    grid.setTotal(songs.length, true);
  };

  const renderArtists = (): void => {
    console.log('[aria-player][BurnBrowser] render artists');
    content.style.display = "grid";
    content.style.padding = "0";
    content.style.gridTemplateColumns = "repeat(auto-fill, minmax(180px, 1fr))";
    content.style.gap = "12px";
    const artists = data.artists.filter((artist) => matches(String(artist.artist || "")));
    grid = new VirtualGrid({
      scroller: content,
      content,
      scrollbarAlignEl,
      gap: 12,
      overscan: 6,
      estimateRowHeight: (_columns, template) => {
        const match = template.match(/([\d.]+)px/);
        return (match ? parseFloat(match[1]) : 200) + 70;
      },
      renderRow: (row, start, end) => {
        for (let i = start; i < end; i++) {
          const artist = artists[i];
          if (!artist) continue;
          const card = document.createElement("div");
          card.className = "artist-card";
          card.draggable = true;
          card.innerHTML = `
            <div class="artist-card-cover">${coverHTML(artist.image_path || "", "fas fa-user")}</div>
            <div class="artist-card-info">
              <div class="artist-card-name">${esc(artist.artist || "Unknown")}</div>
              <div class="artist-card-meta">${artist.album_count || 0} album${artist.album_count === 1 ? "" : "s"}</div>
            </div>`;
          card.addEventListener("dragstart", (event) => {
            suppressArtistClick = true;
            window.setTimeout(() => { suppressArtistClick = false; }, 250);
            setDragPayload(event, { kind: "artist", artist: artist.artist || "" });
          });
          card.addEventListener("click", () => {
            if (suppressArtistClick) return;
            const name = String(artist.artist || "").trim();
            if (!name) return;
            search.value = name;
            setView("albums");
            search.focus();
            search.select();
          });
          row.appendChild(card);
        }
      },
    });
    grid.setTotal(artists.length, true);
  };

  const renderAlbums = (): void => {
    console.log('[aria-player][BurnBrowser] render albums');
    content.style.display = "grid";
    content.style.padding = "0";
    content.style.gridTemplateColumns = "repeat(auto-fill, minmax(180px, 1fr))";
    content.style.gap = "12px";
    const albums = data.albums.filter((album) =>
      matches(`${album.album || ""} ${album.artist || ""}`));
    grid = new VirtualGrid({
      scroller: content,
      content,
      scrollbarAlignEl,
      gap: 12,
      overscan: 6,
      estimateRowHeight: (_columns, template) => {
        const match = template.match(/([\d.]+)px/);
        return (match ? parseFloat(match[1]) : 220) + 80;
      },
      renderRow: (row, start, end) => {
        for (let i = start; i < end; i++) {
          const album = albums[i];
          if (!album) continue;
          const card = document.createElement("div");
          card.className = "album-card";
          card.draggable = true;
          card.innerHTML = `
            <div class="album-card-cover">${coverHTML(album.cover_art_path || "")}</div>
            <div class="album-card-info">
              <div class="album-card-name">${esc(album.album || "Unknown")}</div>
              <div class="album-card-meta" style="color:var(--accent);">${esc(album.artist || "Unknown Artist")}</div>
              <div class="album-card-meta">${album.year ? `${album.year} · ` : ""}${album.song_count || 0} song${album.song_count === 1 ? "" : "s"}</div>
            </div>`;
          card.addEventListener("dragstart", (event) => {
            setDragPayload(event, {
              kind: "album", album: album.album || "", artist: album.artist || "",
            });
          });
          row.appendChild(card);
        }
      },
    });
    grid.setTotal(albums.length, true);
  };

  const renderPlaylists = (): void => {
    console.log('[aria-player][BurnBrowser] render playlists');
    content.style.display = "grid";
    content.style.padding = "0";
    content.style.gridTemplateColumns = "repeat(auto-fill, minmax(220px, 1fr))";
    content.style.gap = "12px";
    const playlists = data.playlists.filter((pl) => matches(String(pl.name || "")));
    grid = new VirtualGrid({
      scroller: content,
      content,
      scrollbarAlignEl,
      gap: 12,
      overscan: 6,
      estimateRowHeight: () => 84,
      renderRow: (row, start, end) => {
        for (let i = start; i < end; i++) {
          const pl = playlists[i];
          if (!pl) continue;
          const card = document.createElement("div");
          card.className = "cd-burn-playlist-card";
          card.draggable = true;
          card.innerHTML = `
            <i class="fas fa-list"></i>
            <span class="cd-burn-playlist-name">${esc(pl.name || "Playlist")}</span>
            <span class="cd-burn-playlist-count">${pl.song_count || 0}</span>`;
          card.addEventListener("dragstart", (event) => {
            setDragPayload(event, {
              kind: "playlist", id: Number(pl.id) || 0, name: String(pl.name || "Playlist"),
            });
          });
          row.appendChild(card);
        }
      },
    });
    grid.setTotal(playlists.length, true);
  };

  const handleCardSize = (): void => updateTrackTemplate();
  window.addEventListener("resize", handleCardSize);
  document.addEventListener("card-size-changed", handleCardSize);
  let trackResizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    trackResizeObserver = new ResizeObserver(() => updateTrackTemplate());
    trackResizeObserver.observe(content);
    if (content.parentElement) trackResizeObserver.observe(content.parentElement);
  }

  const render = (): void => {
    destroyGrid();
    setViewButtons();
    if (view === "tracks") renderTracks();
    else if (view === "artists") renderArtists();
    else if (view === "albums") renderAlbums();
    else renderPlaylists();
    const active = grid;
    requestAnimationFrame(() => {
      if (!active || grid !== active) return;
      updateTrackTemplate();
      console.log('[aria-player][BurnBrowser] grid-size', {
        view,
        contentWidth: content.clientWidth,
        contentScrollWidth: content.scrollWidth,
        browserWidth: host.clientWidth,
        parentWidth: content.parentElement?.clientWidth || 0,
        windowWidth: window.innerWidth,
        template: getComputedStyle(content).gridTemplateColumns,
      });
      active.refresh();
    });
  };

  const setView = (next: BurnView): void => {
    if (view === next) return;
    view = next;
    render();
  };

  host.querySelectorAll<HTMLElement>("[data-burn-view]").forEach((button) => {
    button.addEventListener("click", () => setView(button.dataset.burnView as BurnView));
  });
  search.addEventListener("input", render);
  render();

  return {
    setView,
    destroy: () => {
      window.removeEventListener("resize", handleCardSize);
      document.removeEventListener("card-size-changed", handleCardSize);
      trackResizeObserver?.disconnect();
      trackResizeObserver = null;
      destroyGrid();
      host.innerHTML = "";
    },
  };
}

export type { BurnView };
