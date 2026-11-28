// ── Music Backup selection tree ──
//
// Artist → album → song plus playlists, with independent available/selected
// views over one shared node graph.

export type NodeType = "library" | "artist" | "album" | "song" | "playlist" | "group";
export type Mode = "available" | "selected";

export interface Node {
  key: string;
  type: NodeType;
  label: string;
  artist?: string;
  album?: string;
  id?: number;
  path?: string;
  parentKey?: string;
  children: string[];
}

export interface TreeState {
  nodes: Map<string, Node>;
  selection: Set<string>;
  picked: Set<string>;
  expanded: Set<string>;
}

export function createTreeState(): TreeState {
  return {
    nodes: new Map(),
    selection: new Set(),
    picked: new Set(),
    expanded: new Set(),
  };
}

export function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c] as string));
}

function artistKey(name: string): string { return `artist:${name}`; }

function primaryArtistName(value: unknown): string {
  const text = String(value || "Unknown Artist").trim();
  const lower = text.toLowerCase();
  const separators = [
    ";", " feat. ", " ft. ", " featuring ", " & ", " vs. ", " vs ",
    " / ", " — ", " - ", " as ",
  ];
  let cut = text.length;
  for (const sep of separators) {
    const index = lower.indexOf(sep);
    if (index >= 0 && index < cut) cut = index;
  }
  const comma = lower.indexOf(",");
  if (comma >= 0 && comma < cut) cut = comma;
  return text.slice(0, cut).trim() || "Unknown Artist";
}
function albumKey(artist: string, album: string): string {
  return `album:${JSON.stringify([artist, album])}`;
}
function songKey(song: any): string { return `song:${song.id ?? song.file_path}`; }
function playlistKey(id: number): string { return `playlist:${id}`; }

export function buildNodes(state: TreeState, songs: any[], playlists: any[]): void {
  state.nodes.clear();
  state.nodes.set("library", {
    key: "library", type: "library", label: "Entire library", children: [],
  });

  interface ArtistGroup {
    displays: Map<string, number>;
    albums: Map<string, any[]>;
  }
  const artists = new Map<string, ArtistGroup>();
  for (const song of songs) {
    const display = primaryArtistName(song.artist);
    const key = display.toLowerCase();
    let group = artists.get(key);
    if (!group) {
      group = { displays: new Map(), albums: new Map() };
      artists.set(key, group);
    }
    group.displays.set(display, (group.displays.get(display) || 0) + 1);
    const album = String(song.album || "Unknown Album");
    if (!group.albums.has(album)) group.albums.set(album, []);
    group.albums.get(album)!.push(song);
  }

  for (const [key, group] of artists) {
    const artist = Array.from(group.displays.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
    const ak = artistKey(key);
    state.nodes.set(ak, { key: ak, type: "artist", label: artist, artist, children: [] });
    state.nodes.get("library")!.children.push(ak);
    for (const [album, albumSongs] of group.albums) {
      const alk = albumKey(artist, album);
      state.nodes.set(alk, {
        key: alk, type: "album", label: album, artist, album, parentKey: ak, children: [],
      });
      state.nodes.get(ak)!.children.push(alk);
      for (const song of albumSongs) {
        const sk = songKey(song);
        state.nodes.set(sk, {
          key: sk, type: "song", label: String(song.title || "Unknown"),
          artist: String(song.artist || artist), album,
          id: Number(song.id) || undefined,
          path: String(song.file_path || ""), parentKey: alk, children: [],
        });
        state.nodes.get(alk)!.children.push(sk);
      }
    }
  }

  if (playlists.length) {
    const gk = "group:playlists";
    state.nodes.set(gk, { key: gk, type: "group", label: "Playlists", children: [] });
    for (const pl of playlists) {
      const pk = playlistKey(Number(pl.id) || 0);
      state.nodes.set(pk, {
        key: pk, type: "playlist", label: String(pl.name || "Playlist"),
        id: Number(pl.id) || 0, parentKey: gk, children: [],
      });
      state.nodes.get(gk)!.children.push(pk);
    }
  }

  for (const key of Array.from(state.selection)) {
    if (!state.nodes.has(key) || key.startsWith("group:")) state.selection.delete(key);
  }
  for (const key of Array.from(state.picked)) {
    if (!state.nodes.has(key)) state.picked.delete(key);
  }
  for (const key of Array.from(state.expanded)) {
    if (!state.nodes.has(key)) state.expanded.delete(key);
  }
}

function walkParents(state: TreeState, key: string): Node[] {
  const out: Node[] = [];
  let node = state.nodes.get(key);
  while (node?.parentKey) {
    node = state.nodes.get(node.parentKey);
    if (node) out.push(node);
  }
  return out;
}

function covered(state: TreeState, key: string): boolean {
  if (state.selection.has("library")) return true;
  if (state.selection.has(key)) return true;
  return walkParents(state, key).some((node) => state.selection.has(node.key));
}

function hasSelectedDesc(state: TreeState, key: string): boolean {
  const node = state.nodes.get(key);
  if (!node) return false;
  return node.children.some((child) =>
    state.selection.has(child) || hasSelectedDesc(state, child));
}

function matches(state: TreeState, node: Node, query: string): boolean {
  if (!query) return true;
  return node.label.toLowerCase().includes(query)
    || node.children.some((child) => {
      const childNode = state.nodes.get(child);
      return !!childNode && matches(state, childNode, query);
    });
}

function shouldShow(state: TreeState, key: string, mode: Mode, query: string): boolean {
  const node = state.nodes.get(key);
  if (!node) return false;
  if (mode === "available") {
    if (state.selection.has("library")) return false;
    if (covered(state, key)) return false;
    return matches(state, node, query);
  }
  if (node.type === "library") return state.selection.has("library");
  if (state.selection.has("library")) return false;
  if (state.selection.has(key)) return true;
  if (covered(state, key) || hasSelectedDesc(state, key)) {
    return query ? matches(state, node, query) : true;
  }
  return false;
}

export function renderTree(state: TreeState, mode: Mode, query: string): string {
  if (mode === "available" && state.selection.has("library")) {
    return `<div class="cd-backup-empty">Everything is selected.</div>`;
  }
  const roots = ["library", ...Array.from(state.nodes.values())
    .filter((n) => n.type === "artist")
    .map((n) => n.key), "group:playlists"];
  const html: string[] = [];
  const seen = new Set<string>();

  const render = (key: string, depth: number): void => {
    if (seen.has(key) || !shouldShow(state, key, mode, query)) return;
    seen.add(key);
    const node = state.nodes.get(key);
    if (!node) return;
    if (node.type === "library" && mode === "selected") {
      html.push(renderRow(state, node, depth, mode));
      return;
    }
    if (node.type === "library") return;
    const kids = node.children.filter((child) => shouldShow(state, child, mode, query));
    const expanded = !!query || state.expanded.has(key)
      || (mode === "selected" && hasSelectedDesc(state, key));
    html.push(renderRow(state, node, depth, mode, kids.length > 0, expanded));
    if (expanded) kids.forEach((child) => render(child, depth + 1));
  };
  roots.forEach((key) => render(key, 0));
  return html.join("") || `<div class="cd-backup-empty">Nothing here.</div>`;
}

function renderRow(state: TreeState, node: Node, depth: number, mode: Mode,
                    hasKids = false, expanded = false): string {
  const picked = state.picked.has(node.key);
  const action = node.type === "group"
      || (mode === "selected" && node.type !== "library" && !state.selection.has(node.key))
    ? ""
    : mode === "available"
      ? `<button class="btn" data-add-key="${esc(node.key)}">Add</button>`
      : `<button class="icon-btn" data-remove-key="${esc(node.key)}" title="Remove"><i class="fas fa-times"></i></button>`;
  const chevron = hasKids
    ? `<span class="cd-backup-chevron" data-expand-key="${esc(node.key)}"><i class="fas fa-chevron-${expanded ? "down" : "right"}"></i></span>`
    : `<span class="cd-backup-chevron"></span>`;
  const icon = node.type === "song" ? "fa-music"
    : node.type === "artist" ? "fa-user"
    : node.type === "playlist" ? "fa-list"
    : "fa-layer-group";
  const iconHtml = node.type === "album"
    ? `<i class="cd-icon"></i>`
    : `<i class="fas ${icon}"></i>`;
  return `
    <div class="cd-backup-node${picked ? " picked" : ""}" data-node-key="${esc(node.key)}" data-mode="${mode}" draggable="${node.type !== "group"}">
      <span style="width:${depth * 16}px; flex-shrink:0;"></span>
      ${chevron}
      <span class="cd-backup-node-icon">${iconHtml}</span>
      <span class="cd-backup-node-label">${esc(node.label)}</span>
      ${action}
    </div>`;
}

export function addKey(state: TreeState, key: string): void {
  if (!state.nodes.has(key) || key.startsWith("group:")) return;
  if (key === "library") {
    state.selection.clear();
    state.selection.add("library");
  } else if (!state.selection.has("library")) {
    if (state.selection.has(key)) return;
    if (state.nodes.get(key)?.type === "artist" || state.nodes.get(key)?.type === "album") {
      for (const child of state.nodes.get(key)!.children) {
        state.selection.delete(child);
        const grandchildren = state.nodes.get(child)?.children || [];
        grandchildren.forEach((g) => state.selection.delete(g));
      }
    }
    state.selection.add(key);
  }
  state.picked.clear();
}

export function removeKey(state: TreeState, key: string): void {
  state.selection.delete(key);
  if (key === "library") state.selection.clear();
  state.picked.clear();
}

export function toggleExpanded(state: TreeState, key: string): void {
  if (state.expanded.has(key)) state.expanded.delete(key);
  else state.expanded.add(key);
}

export function togglePicked(state: TreeState, key: string): void {
  if (state.picked.has(key)) state.picked.delete(key);
  else state.picked.add(key);
}

export function selectionItems(state: TreeState): any[] {
  const items: any[] = [];
  for (const key of state.selection) {
    const node = state.nodes.get(key);
    if (!node) continue;
    items.push({
      type: node.type, label: node.label, artist: node.artist,
      album: node.album, id: node.id, path: node.path,
    });
  }
  return items;
}
