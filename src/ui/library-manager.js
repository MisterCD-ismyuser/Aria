import { $ } from '../../db.js';
import * as config from '../../config.js';
import * as bridge from '../../bridge.js';
import { escHtml, formatDuration, localUrl } from './shared.js';
import { closeOnOutsideClick } from './modal-helpers.js';

// ── Cover Art Conflict Toast & Resolution ──

let _coverConflicts = [];

document.addEventListener('cover-art-conflicts', (e) => {
    _coverConflicts = (e.detail && e.detail.conflicts) || [];
    if (!_coverConflicts.length) return;
    const toast = $('cover-conflict-toast');
    if (toast) toast.style.display = '';
    setTimeout(() => {
        if (toast) toast.style.display = 'none';
    }, 15000);
});

if ($('cover-conflict-toast')) {
    $('cover-conflict-toast').addEventListener('click', (e) => {
        if (e.target.id === 'cover-conflict-toast-close' || e.target.closest('#cover-conflict-toast-close')) {
            $('cover-conflict-toast').style.display = 'none';
            return;
        }
        $('cover-conflict-toast').style.display = 'none';
        const modal = $('settings-modal');
        if (modal) modal.style.display = 'flex';
        document.dispatchEvent(new Event('open-settings'));
        document.querySelectorAll('.settings-tab').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.settings-tab-panel').forEach(p => p.classList.remove('active'));
        const libTab = document.querySelector('.settings-tab[data-tab="library"]');
        const libPanel = document.querySelector('.settings-tab-panel[data-tab-panel="library"]');
        if (libTab) libTab.classList.add('active');
        if (libPanel) libPanel.classList.add('active');
        renderCoverConflicts();
        setTimeout(() => {
            const section = $('cover-conflicts-section');
            if (section) section.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 200);
    });
}

export function renderCoverConflicts() {
    const section = $('cover-conflicts-section');
    const list = $('cover-conflicts-list');
    if (!section || !list || !_coverConflicts.length) return;
    section.style.display = '';
    list.innerHTML = '';

    _coverConflicts.forEach((conflict, ci) => {
        const row = document.createElement('div');
        row.className = 'cover-conflict-row';
        row.innerHTML = `
            <div class="cover-conflict-dir" title="${escHtml(conflict.dir_path)}">${escHtml(conflict.dir_path)}</div>
            <div class="cover-compare">
                ${(conflict.albums || []).map((a, i) => `
                    <div class="cover-option" data-conflict="${ci}" data-index="${i}">
                        <img src="${localUrl(a.pending_path)}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">
                        <div style="display:none; width:120px; height:120px; background:var(--bg-panel); border-radius:4px; align-items:center; justify-content:center; color:var(--text-muted); font-size: calc(32px + var(--font-offset)); margin-bottom:6px;">🎵</div>
                        <div class="cover-label">${escHtml(a.album)}</div>
                        <div class="cover-artist">${escHtml(a.artist)}</div>
                    </div>
                `).join('')}
            </div>
            <div class="cover-resolve-bar">
                <label><input type="radio" name="cover-choice-${ci}" value="first" checked> ${(conflict.albums || [])[0]?.album || 'First'} as cover.jpg</label>
                <label><input type="radio" name="cover-choice-${ci}" value="second"> ${(conflict.albums || [])[1]?.album || 'Second'} as cover.jpg</label>
                <label><input type="radio" name="cover-choice-${ci}" value="both"> Keep Both</label>
                <button class="btn btn-primary" style="margin-left:auto; padding:4px 12px; font-size: calc(11px + var(--font-offset));">Apply</button>
            </div>
        `;

        row.querySelectorAll('.cover-option').forEach(opt => {
            opt.addEventListener('click', () => {
                row.querySelectorAll('.cover-option').forEach(o => o.classList.remove('selected'));
                opt.classList.add('selected');
                const idx = parseInt(opt.dataset.index);
                const radios = row.querySelectorAll('input[name="cover-choice-' + ci + '"]');
                const val = idx === 0 ? 'first' : 'second';
                radios.forEach(r => { r.checked = r.value === val; });
            });
        });

        row.querySelector('button').addEventListener('click', () => {
            const choice = row.querySelector('input[name="cover-choice-' + ci + '"]:checked')?.value || 'first';
            bridge.resolveCoverConflict(conflict.dir_path, choice);
            _coverConflicts = _coverConflicts.filter((c, i) => i !== ci);
            if (_coverConflicts.length) {
                renderCoverConflicts();
            } else {
                const section = $('cover-conflicts-section');
                if (section) section.style.display = 'none';
                const list = $('cover-conflicts-list');
                if (list) list.innerHTML = '';
            }
        });

        list.appendChild(row);
    });
}

// ── Library Folder Management ──

export async function renderFolders() {
    const list = $('library-folders-list');
    if (!list) return;
    let roots = config.get('library_folders', []);

    // Fetch folder data from the songs table (DB, source of truth)
    let folders = [];
    try {
        const result = bridge.getLibraryFolders();
        const json = (result && typeof result.then === 'function') ? await result : result;
        folders = JSON.parse(json || '[]');
    } catch (_) {}

    // If config has no roots but the DB has songs, derive roots from DB and
    // auto-repair config.json. The DB is the authoritative durable store.
    // Only runs once at initial load — not on every re-render — so that
    // user-initiated deletes are not undone by stale DB entries.
    if (!_autoRepairDone && !roots.length && folders.length) {
        _autoRepairDone = true;
        const allDirs = [...new Set(folders.map(f => f.folder))];
        const rootCandidates = new Set();
        for (const d of allDirs) {
            const parts = d.split('/').filter(Boolean);
            if (parts.length >= 2) rootCandidates.add('/' + parts.slice(0, 2).join('/'));
            else if (parts.length === 1) rootCandidates.add('/' + parts[0]);
        }
        roots = [...rootCandidates];
        config.set('library_folders', roots);
    }

    // Safety-net: notify all pages when the folder list changes, so
    // song cards, artist grids, etc. rebuild from fresh DB data.
    if (_previousRoots !== null && JSON.stringify(roots) !== JSON.stringify(_previousRoots)) {
        document.dispatchEvent(new Event('library-songs-changed'));
    }
    _previousRoots = [...roots];

    if (!folders.length && !roots.length) {
        list.innerHTML = '<div class="library-empty-state">No folders added yet.</div>';
        return;
    }

    const expandedPaths = new Set();
    list.querySelectorAll('.folder-row').forEach(row => {
        if (row.dataset.collapsed === 'false') expandedPaths.add(row.dataset.path);
    });

    list.innerHTML = '';
    for (const rootPath of roots) {
        const rootName = rootPath.split('/').filter(Boolean).pop() || rootPath;
        const rootNode = { name: rootName, path: rootPath, children: new Map(), count: 0, durationMs: 0, isRoot: true };
        for (const f of folders) {
            if (!f.folder.startsWith(rootPath + '/') && f.folder !== rootPath) continue;
            const rel = f.folder === rootPath ? '' : f.folder.slice(rootPath.length + 1);
            const parts = rel ? rel.split('/') : [];
            let node = rootNode;
            for (const part of parts) {
                if (!node.children.has(part)) {
                    node.children.set(part, { name: part, path: node.path + '/' + part, children: new Map(), count: 0, durationMs: 0, isRoot: false });
                }
                node = node.children.get(part);
            }
            node.count = f.count;
            node.durationMs = f.total_duration_ms || 0;
        }
        renderTreeNode(rootNode, 0, list, roots);
    }

    if (expandedPaths.size) {
        list.querySelectorAll('.folder-row').forEach(row => {
            if (expandedPaths.has(row.dataset.path)) {
                row.dataset.collapsed = 'false';
                const chevron = row.querySelector('.folder-toggle i');
                if (chevron) chevron.className = 'fas fa-chevron-down';
                const fIcon = row.querySelector('.fa-folder, .fa-folder-open');
                if (fIcon) fIcon.className = 'fas fa-folder-open';
            }
        });
        list.querySelectorAll('.folder-row').forEach(row => {
            if (row.dataset.collapsed === 'false' && parseInt(row.style.paddingLeft) === 12) {
                showDirectChildren(row);
            }
        });
    }
}

function renderTreeNode(node, depth, parentEl, roots) {
    const sortedChildren = [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name));
    const hasChildren = sortedChildren.length > 0;
    const totalCount = aggregateCount(node);
    const totalDur = aggregateDuration(node);
    const durStr = formatDuration(totalDur);

    const row = document.createElement('div');
    row.className = 'folder-row' + (depth > 0 ? ' folder-tree-child' : '');
    row.style.paddingLeft = (12 + depth * 20) + 'px';
    row.dataset.collapsed = 'true';
    row.dataset.path = node.path;

    const toggleBtn = hasChildren
        ? `<span class="folder-toggle"><i class="fas fa-chevron-right"></i></span>`
        : `<span class="folder-toggle" style="visibility:hidden;"><i class="fas fa-chevron-right"></i></span>`;

    const icon = hasChildren ? 'fa-folder' : 'fa-folder';
    const actions = `
        <span class="folder-delete" title="Remove folder">
            <i class="fas fa-trash"></i>
            <span class="folder-delete-text" style="display:none;">Delete?</span>
        </span>
    `;

    row.innerHTML = `
        ${toggleBtn}
        <i class="fas ${icon}" style="color:var(--accent); font-size: calc(13px + var(--font-offset)); flex-shrink:0;"></i>
        <span class="folder-path" title="${escHtml(node.path)}">${escHtml(node.name)}</span>
        ${depth === 0 ? `<span class="folder-meta">${totalCount} songs · ${durStr}</span>` : ''}
        ${actions}
    `;

    parentEl.appendChild(row);

    if (hasChildren) {
        for (const child of sortedChildren) {
            renderTreeNode(child, depth + 1, parentEl, roots);
        }
        collapseAllDescendants(row);

        row.querySelector('.folder-toggle').addEventListener('click', (e) => {
            e.stopPropagation();
            const isCollapsed = row.dataset.collapsed === 'true';
            row.dataset.collapsed = isCollapsed ? 'false' : 'true';
            const toggleIcon = row.querySelector('.folder-toggle i');
            toggleIcon.className = isCollapsed ? 'fas fa-chevron-down' : 'fas fa-chevron-right';
            const folderIcon = row.querySelector('.fa-folder, .fa-folder-open');
            if (folderIcon) {
                folderIcon.className = isCollapsed ? 'fas fa-folder-open' : 'fas fa-folder';
            }
            if (isCollapsed) {
                showDirectChildren(row);
            } else {
                collapseAllDescendants(row);
            }
        });
    }

    const deleteBtn = row.querySelector('.folder-delete');
    deleteBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const textEl = deleteBtn.querySelector('.folder-delete-text');
        const iconEl = deleteBtn.querySelector('.fa-trash');
        if (deleteBtn.dataset.confirmed === 'true') {
            stopScanPoll();
            await bridge.removeFolderSongs(node.path);
            document.dispatchEvent(new Event('library-songs-changed'));
            if (node.isRoot) {
                const updated = roots.filter(r => r !== node.path);
                config.set('library_folders', updated);
            }
            renderFolders();
        } else {
            deleteBtn.dataset.confirmed = 'true';
            iconEl.style.color = '#e74c3c';
            textEl.style.display = 'inline';
            setTimeout(() => {
                deleteBtn.dataset.confirmed = '';
                iconEl.style.color = '';
                textEl.style.display = 'none';
            }, 3000);
        }
    });
}

function collapseAllDescendants(node) {
    const nodeLevel = parseInt(node.style.paddingLeft);
    let next = node.nextSibling;
    while (next && next.classList.contains('folder-tree-child') &&
           parseInt(next.style.paddingLeft) > nodeLevel) {
        next.style.display = 'none';
        next.dataset.collapsed = 'true';
        const chevron = next.querySelector('.folder-toggle i');
        if (chevron) chevron.className = 'fas fa-chevron-right';
        const fIcon = next.querySelector('.fa-folder, .fa-folder-open');
        if (fIcon) fIcon.className = 'fas fa-folder';
        next = next.nextSibling;
    }
}

function showDirectChildren(node) {
    const nodeLevel = parseInt(node.style.paddingLeft);
    const childLevel = nodeLevel + 20;
    let next = node.nextSibling;
    while (next && next.classList.contains('folder-tree-child') &&
           parseInt(next.style.paddingLeft) > nodeLevel) {
        if (parseInt(next.style.paddingLeft) === childLevel) {
            next.style.display = '';
            if (next.dataset.collapsed === 'false') {
                showDirectChildren(next);
            }
        }
        next = next.nextSibling;
    }
}

function aggregateCount(node) {
    if (!node.children.size) return node.count;
    let total = node.count;
    for (const c of node.children.values()) total += aggregateCount(c);
    return total;
}

function aggregateDuration(node) {
    if (!node.children.size) return node.durationMs;
    let total = node.durationMs;
    for (const c of node.children.values()) total += aggregateDuration(c);
    return total;
}

export async function renderAudiobookFolders() {
    const list = $('audiobook-folders-list');
    if (!list) return;

    // Load root folders from config
    let roots = config.get('audiobook_folders', []);

    // Fetch folder data from the audiobook table (DB, source of truth)
    let folders = [];
    try {
        const result = bridge.getAudiobookFolders();
        const json = (result && typeof result.then === 'function') ? await result : result;
        folders = JSON.parse(json || '[]');
    } catch (_) {}

    if (!folders.length && !roots.length) {
        list.innerHTML = '<div class="library-empty-state">No audiobook folders added yet. Add a folder containing your audiobooks (MP3, FLAC, M4B, etc).</div>';
        return;
    }

    const expandedPaths = new Set();
    list.querySelectorAll('.folder-row').forEach(row => {
        if (row.dataset.collapsed === 'false') expandedPaths.add(row.dataset.path);
    });

    list.innerHTML = '';
    for (const rootPath of roots) {
        const rootName = rootPath.split('/').filter(Boolean).pop() || rootPath;
        const rootNode = { name: rootName, path: rootPath, children: new Map(), count: 0, durationMs: 0, isRoot: true };
        for (const f of folders) {
            if (!f.folder.startsWith(rootPath + '/') && f.folder !== rootPath) continue;
            const rel = f.folder === rootPath ? '' : f.folder.slice(rootPath.length + 1);
            const parts = rel ? rel.split('/') : [];
            let node = rootNode;
            for (const part of parts) {
                if (!node.children.has(part)) {
                    node.children.set(part, { name: part, path: node.path + '/' + part, children: new Map(), count: 0, durationMs: 0, isRoot: false });
                }
                node = node.children.get(part);
            }
            node.count = f.count;
            node.durationMs = f.total_duration_ms || 0;
        }
        renderAudiobookTreeNode(rootNode, 0, list, roots);
    }

    if (expandedPaths.size) {
        list.querySelectorAll('.folder-row').forEach(row => {
            if (expandedPaths.has(row.dataset.path)) {
                row.dataset.collapsed = 'false';
                const chevron = row.querySelector('.folder-toggle i');
                if (chevron) chevron.className = 'fas fa-chevron-down';
                const fIcon = row.querySelector('.fa-folder, .fa-folder-open');
                if (fIcon) fIcon.className = 'fas fa-folder-open';
            }
        });
        list.querySelectorAll('.folder-row').forEach(row => {
            if (row.dataset.collapsed === 'false' && parseInt(row.style.paddingLeft) === 12) {
                showAudiobookDirectChildren(row);
            }
        });
    }
}

function renderAudiobookTreeNode(node, depth, parentEl, roots) {
    const sortedChildren = [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name));
    const hasChildren = sortedChildren.length > 0;
    const totalCount = aggregateCount(node);
    const totalDur = aggregateDuration(node);
    const durStr = totalDur > 0 ? formatDuration(totalDur) : '';

    const row = document.createElement('div');
    row.className = 'folder-row' + (depth > 0 ? ' folder-tree-child' : '');
    row.style.paddingLeft = (12 + depth * 20) + 'px';
    row.dataset.collapsed = 'true';
    row.dataset.path = node.path;

    const toggleBtn = hasChildren
        ? `<span class="folder-toggle"><i class="fas fa-chevron-right"></i></span>`
        : `<span class="folder-toggle" style="visibility:hidden;"><i class="fas fa-chevron-right"></i></span>`;

    const icon = 'fa-book-open';
    const actions = `
        <span class="folder-delete" title="Remove folder">
            <i class="fas fa-trash"></i>
            <span class="folder-delete-text" style="display:none;">Delete?</span>
        </span>
    `;

    row.innerHTML = `
        ${toggleBtn}
        <i class="fas ${icon}" style="color:var(--accent); font-size: calc(13px + var(--font-offset)); flex-shrink:0;"></i>
        <span class="folder-path" title="${escHtml(node.path)}">${escHtml(node.name)}</span>
        ${depth === 0 ? `<span class="folder-meta">${totalCount} book${totalCount !== 1 ? 's' : ''}${durStr ? ' · ' + durStr : ''}</span>` : ''}
        ${actions}
    `;

    parentEl.appendChild(row);

    if (hasChildren) {
        for (const child of sortedChildren) {
            renderAudiobookTreeNode(child, depth + 1, parentEl, roots);
        }
        collapseAudiobookAllDescendants(row);

        row.querySelector('.folder-toggle').addEventListener('click', (e) => {
            e.stopPropagation();
            const isCollapsed = row.dataset.collapsed === 'true';
            row.dataset.collapsed = isCollapsed ? 'false' : 'true';
            const toggleIcon = row.querySelector('.folder-toggle i');
            toggleIcon.className = isCollapsed ? 'fas fa-chevron-down' : 'fas fa-chevron-right';
            const folderIcon = row.querySelector('.fa-folder, .fa-folder-open, .fa-book-open');
            if (folderIcon) folderIcon.className = `fas ${isCollapsed ? 'fa-folder-open' : 'fa-folder'}`;
            if (isCollapsed) {
                showAudiobookDirectChildren(row);
            } else {
                hideAudiobookDescendants(row);
            }
        });
    }

    // Delete button (two-click confirm)
    const deleteBtn = row.querySelector('.folder-delete');
    if (deleteBtn) {
        deleteBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const textEl = deleteBtn.querySelector('.folder-delete-text');
            const iconEl = deleteBtn.querySelector('.fa-trash');
            if (deleteBtn.dataset.confirmed === 'true') {
                await bridge.removeFolderAudiobooks(node.path);
                if (node.isRoot) {
                    const updated = roots.filter(r => r !== node.path);
                    config.set('audiobook_folders', updated);
                }
                renderAudiobookFolders();
            } else {
                deleteBtn.dataset.confirmed = 'true';
                iconEl.style.color = '#e74c3c';
                textEl.style.display = 'inline';
                setTimeout(() => {
                    deleteBtn.dataset.confirmed = '';
                    iconEl.style.color = '';
                    textEl.style.display = 'none';
                }, 3000);
            }
        });
    }
}

function showAudiobookDirectChildren(row) {
    let next = row.nextElementSibling;
    while (next && next.classList.contains('folder-tree-child')) {
        const parentDepth = parseInt(row.style.paddingLeft) || 12;
        const childDepth = parseInt(next.style.paddingLeft) || 12;
        if (childDepth <= parentDepth) break;
        if (childDepth === parentDepth + 20) {
            next.style.display = '';
        }
        next = next.nextElementSibling;
    }
}

function hideAudiobookDescendants(row) {
    let next = row.nextElementSibling;
    const parentDepth = parseInt(row.style.paddingLeft) || 12;
    while (next && next.classList.contains('folder-tree-child')) {
        const childDepth = parseInt(next.style.paddingLeft) || 12;
        if (childDepth <= parentDepth) break;
        next.style.display = 'none';
        next.dataset.collapsed = 'true';
        next = next.nextElementSibling;
    }
}

function collapseAudiobookAllDescendants(row) {
    let next = row.nextElementSibling;
    const parentDepth = parseInt(row.style.paddingLeft) || 12;
    while (next && next.classList.contains('folder-tree-child')) {
        const childDepth = parseInt(next.style.paddingLeft) || 12;
        if (childDepth <= parentDepth) break;
        next.style.display = 'none';
        next = next.nextElementSibling;
    }
}

function _minDurationFilter() {
    const toggle = $('min-duration-toggle');
    if (!toggle || !toggle.checked) return 0;
    const val = parseInt($('min-duration-value')?.value) || 10;
    return Math.max(0, val);
}

export function showStatus(msg) {
    const bar = $('metadata-progress-bar');
    const label = $('metadata-progress-label');
    if (bar) bar.style.display = '';
    if (label) label.textContent = msg;
}

export function hideStatus() {
    const bar = $('metadata-progress-bar');
    if (bar) bar.style.display = 'none';
}

// ── Missing-metadata counter (shown under the scan buttons) ──

export function refreshMissingCount() {
    const el = $('library-missing-count');
    if (!el) return;
    let count = 0;
    try {
        const out = bridge.getMissingMetadataCount(false);
        if (out && typeof out.then === 'function') {
            out.then(n => {
                count = Number(n) || 0;
                fetchBreakdown(el, count);
            });
            return;
        }
        count = Number(out) || 0;
    } catch (_) {
        count = 0;
    }
    fetchBreakdown(el, count);
}

function fetchBreakdown(el, totalCount) {
    try {
        const raw = bridge.getMissingByField();
        function onBreakdown(json) {
            try {
                const bd = JSON.parse(json || '{}');
                renderMissingCount(el, totalCount, bd);
            } catch (_) {
                renderMissingCount(el, totalCount, {});
            }
        }
        if (raw && typeof raw.then === 'function') {
            raw.then(onBreakdown, () => renderMissingCount(el, totalCount, {}));
        } else {
            onBreakdown(raw);
        }
    } catch (_) {
        renderMissingCount(el, totalCount, {});
    }
}

function renderMissingCount(el, count, breakdown) {
    if (!el) return;
    if (count <= 0) {
        el.textContent = 'All metadata complete';
        el.style.color = 'var(--text-muted)';
        return;
    }
    const parts = [];
    for (const [field, n] of Object.entries(breakdown || {})) {
        if (n > 0) parts.push(`${n} ${field}`);
    }
    const summary = parts.length > 0 ? ` - ${parts.join(' · ')}` : '';
    el.textContent = `${count} song${count !== 1 ? 's' : ''} need metadata${summary}`;
    el.style.color = 'var(--text-muted)';
}

// Refresh the counter on app startup, when settings reopen, and on scan completion
document.addEventListener('open-settings', () => {
    setTimeout(() => {
        refreshMissingCount();
        refreshAbsentCount();
    }, 50);
});

// ── Absent metadata counter (Skip N songs checkbox) ──

export function refreshAbsentCount() {
    const el = $('metadata-absent-count');
    if (!el) return;
    let count = 0;
    try {
        const out = bridge.getAbsentMetadataCount();
        if (out && typeof out.then === 'function') {
            out.then(n => { if (el) el.textContent = String(Number(n) || 0); });
            return;
        }
        count = Number(out) || 0;
    } catch (_) {
        count = 0;
    }
    el.textContent = String(count);
}

const skipAbsentCb = $('metadata-skip-absent');
if (skipAbsentCb) {
    skipAbsentCb.addEventListener('change', () => {
        const checked = skipAbsentCb.checked;
        config.set('metadata_skip_absent', checked);
        refreshMissingCount();
    });
    const populateSkipAbsent = () => {
        skipAbsentCb.checked = config.get('metadata_skip_absent', true);
        refreshAbsentCount();
    };
    document.addEventListener('open-settings', populateSkipAbsent);
    populateSkipAbsent();
}

// Persist hide collaboration artists checkbox to config
const hideCollaborationsCb = $('library-hide-collaborations');
if (hideCollaborationsCb) {
    hideCollaborationsCb.addEventListener('change', () => {
        config.set('hide_collaboration_artists', hideCollaborationsCb.checked);
        document.dispatchEvent(new Event('library-songs-changed'));
        // Explicitly refresh the Artists page so the visible list
        // updates immediately without requiring navigation. Safe to
        // call even if the artists page isn't mounted - it no-ops in
        // that case (see refreshArtists in artists-ui.ts).
        if (typeof window.__refreshArtists === 'function') {
            window.__refreshArtists();
        }
    });
    const populateHideColl = () => {
        hideCollaborationsCb.checked = config.get('hide_collaboration_artists', false);
    };
    document.addEventListener('open-settings', populateHideColl);
    populateHideColl();
}

// Persist drag-and-drop insert modes (segmented controls in Settings → General)
function setupDragModeSeg(segId, key, def) {
    const seg = document.getElementById(segId);
    if (!seg) return;
    const btns = seg.querySelectorAll('button[data-value]');
    btns.forEach(btn => {
        btn.addEventListener('click', () => {
            config.set(key, btn.dataset.value);
            btns.forEach(b => b.classList.toggle('active', b === btn));
        });
    });
    const populate = () => {
        const mode = config.get(key, def);
        btns.forEach(b => b.classList.toggle('active', b.dataset.value === mode));
    };
    document.addEventListener('open-settings', populate);
    populate();
}
setupDragModeSeg('drag-song-mode-seg', 'drag_insert_mode', 'pointer');
setupDragModeSeg('drag-artist-mode-seg', 'drag_artist_mode', 'smart_dj');
setupDragModeSeg('drag-album-mode-seg', 'drag_album_mode', 'end');

// Live update absent count as songs get marked absent during scanning
document.addEventListener('metadata-absent-changed', () => {
    refreshAbsentCount();
});

// Refresh counter when a scan finishes or the count event fires
document.addEventListener('scan-finished', () => {
    refreshMissingCount();
});
document.addEventListener('missing-metadata-count', (e) => {
    const el = $('library-missing-count');
    if (!el) return;
    const n = (e && e.detail && Number(e.detail.count)) || 0;
    renderMissingCount(el, n);
});

// Initial fetch (after a short delay so the bridge has time to initialize)
setTimeout(refreshMissingCount, 1500);

// ── Scan polling (used by Intelligent Scan and Force Scan) ──────────

let _scanPollHandle = null;

function _scanAlert(title, body) {
    bridge.playSound('pop.wav');
    bridge.showDesktopNotification(title, body);
}

function pollScanStatus(jobId, onDone, opts) {
    console.log('[aria-player] pollScanStatus: jobId=' + jobId);
    let firstPoll = true;
    const tick = () => {
        let raw;
        try {
            raw = bridge.getScanStatus(jobId);
        } catch (_) {
            _stopScanJobPoll();
            if (opts && opts.failTitle) _scanAlert(opts.failTitle, 'The scan job ended without completing.');
            if (onDone) onDone(null);
            return;
        }
        const handle = (data) => {
            console.log('[aria-player] pollScanStatus: data=' + JSON.stringify(data));
            if (data.done) {
                console.log('[aria-player] pollScanStatus: DONE');
                _stopScanJobPoll();
                if (opts && opts.title && (data.total || 0) > 0) {
                    _scanAlert(opts.title, opts.body ? opts.body(data) : '');
                }
                if (onDone) onDone(data);
            } else if (firstPoll) {
                // Only show status on first poll - ongoing progress comes from signals
                showStatus(`Scanning ${data.current || 0}/${data.total || 0} songs...`);
                firstPoll = false;
            }
        };
        if (raw && typeof raw.then === 'function') {
            raw.then(json => {
                try { handle(JSON.parse(json || '{}')); } catch (_) { handle({}); }
            });
        } else {
            try { handle(JSON.parse(raw || '{}')); } catch (_) { handle({}); }
        }
    };
    _scanPollHandle = setInterval(tick, 300);
    tick();
}

function _stopScanJobPoll() {
    if (_scanPollHandle) {
        clearInterval(_scanPollHandle);
        _scanPollHandle = null;
    }
}

export function askImportOptions(folderPath) {
    return new Promise((resolve) => {
        const modal = $('musicbrainz-modal');
        if (!modal) { resolve({ scope: 'none' }); return; }
        modal.style.display = 'flex';
        const cleanup = () => {
            modal.style.display = 'none';
            modal.onclick = null;
        };
        const countEl = $('import-folder-count');
        if (countEl) {
            countEl.textContent = '';
            Promise.resolve(bridge.countAudioFiles(folderPath)).then((count) => {
                countEl.textContent = `${count} audio file${count === 1 ? '' : 's'} found in this folder.`;
            }).catch(() => {});
        }
        const coverRow = $('musicbrainz-cover-art-row');
        const coverLabel = $('musicbrainz-cover-label');
        const coverCheck = $('musicbrainz-cover-alongside');
        const coverNote = $('musicbrainz-cover-custom-note');
        if (coverRow && coverLabel && coverCheck && coverNote) {
            coverRow.style.display = '';
            const customPath = config.get('album_art_custom_path', '');
            if (customPath) {
                coverLabel.style.display = 'none';
                coverNote.style.display = '';
                coverCheck.checked = false;
            } else {
                coverLabel.style.display = 'flex';
                coverNote.style.display = 'none';
                coverCheck.checked = !!config.get('album_art_alongside', false);
                coverCheck.onchange = () => {
                    const alongside = !!coverCheck.checked;
                    bridge.setAlbumArtSetting(alongside);
                    config.set('album_art_alongside', alongside);
                    config.set('album_art_custom_path', '');
                };
            }
        }
        $('musicbrainz-enable').onclick = () => { cleanup(); resolve({ scope: 'full' }); };
        $('musicbrainz-skip').onclick = () => { cleanup(); resolve({ scope: 'none' }); };
        closeOnOutsideClick(modal, () => { cleanup(); resolve({ scope: 'none' }); });
    });
}

let _folderProgressTimeout = null;
let _scanPollInterval = null;
let _audiobookScanPollInterval = null;
let _autoRepairDone = false;
let _previousRoots = null;

export function startScanPoll() {
    if (_scanPollInterval) return;
    _scanPollInterval = setInterval(() => renderFolders(), 200);
}

export function stopScanPoll() {
    if (_scanPollInterval) {
        clearInterval(_scanPollInterval);
        _scanPollInterval = null;
    }
}

function startAudiobookScanPoll() {
    if (_audiobookScanPollInterval) return;
    _audiobookScanPollInterval = setInterval(() => renderAudiobookFolders(), 200);
}

function stopAudiobookScanPoll() {
    if (_audiobookScanPollInterval) {
        clearInterval(_audiobookScanPollInterval);
        _audiobookScanPollInterval = null;
    }
}

document.addEventListener('library-import-done', () => {
    stopScanPoll();
    renderFolders();
    renderCoverConflicts();
    document.dispatchEvent(new Event('library-songs-changed'));
});

document.addEventListener('audiobooks-changed', () => {
    stopAudiobookScanPoll();
    renderAudiobookFolders();
    const btn = document.getElementById('audiobook-add-folder');
    if (btn) {
        btn.disabled = false;
        btn.innerHTML = '<i class="fas fa-plus" style="color:var(--accent);"></i> <span>Add Folder</span>';
    }
});

// ── Library Tab Buttons ──

export function importMusicFolderPath(path, scope = 'none') {
    if (!path) return;
    const roots = config.get('library_folders', []);
    if (!roots.includes(path)) {
        roots.push(path);
        config.set('library_folders', roots);
        renderFolders();
    }
    startScanPoll();
    bridge.importFolder(path, scope, _minDurationFilter(), true);
}

export async function pickAndImportMusicFolder(btn) {
    if (btn) {
        btn.disabled = true;
        const label = btn.querySelector('span');
        if (label) label.textContent = 'Choosing folder...';
    }
    try {
        const path = await bridge.pickFolder();
        if (!path) {
            if (btn) {
                btn.disabled = false;
                const label = btn.querySelector('span');
                if (label) label.textContent = 'Add Folder';
            }
            return;
        }
        const roots = config.get('library_folders', []);
        if (!roots.includes(path)) {
            roots.push(path);
            config.set('library_folders', roots);
            renderFolders();
        }
        if (btn) {
            const label = btn.querySelector('span');
            if (label) label.textContent = 'Importing...';
        }
        const { scope } = await askImportOptions(path);
        importMusicFolderPath(path, scope);
    } catch (_) {}
    if (btn) {
        btn.disabled = false;
        const label = btn.querySelector('span');
        if (label) label.textContent = 'Add Folder';
    }
}

if ($('library-add-folder')) $('library-add-folder').addEventListener('click', () => {
    pickAndImportMusicFolder($('library-add-folder'));
});
if ($('empty-library-add-folder')) $('empty-library-add-folder').addEventListener('click', () => {
    pickAndImportMusicFolder($('empty-library-add-folder'));
});

if ($('library-rescan-all')) $('library-rescan-all').addEventListener('click', async () => {
    const btn = $('library-rescan-all');
    const icon = btn.querySelector('i');
    icon.className = 'fas fa-circle-notch fa-spin';
    btn.disabled = true;
    const roots = config.get('library_folders', []);
    const minDur = _minDurationFilter();
    startScanPoll();
    if (roots.length > 0) {
        bridge.importFolder(roots[0], 'none', minDur, false);
        for (let i = 1; i < roots.length; i++) {
            bridge.importFolder(roots[i], 'none', minDur, false);
        }
    } else {
        stopScanPoll();
    }
    setTimeout(() => {
        icon.className = 'fas fa-sync-alt';
        btn.disabled = false;
    }, 5000);
});

// ── Scan: File Tags ──────────────────────────────────────────────

if ($('scan-file-tags')) $('scan-file-tags').addEventListener('click', async () => {
    const btn = $('scan-file-tags');
    const label = btn.querySelector('span');
    const origLabel = label.textContent;
    btn.disabled = true;
    showStatus('Scanning file tags...');
    try {
        const result = bridge.startFileTagScan();
        const json = (result && typeof result.then === 'function') ? await result : result;
        const data = JSON.parse(json || '{}');
        const jobId = data.job_id;
        if (!jobId) { showStatus('Scan failed to start'); label.textContent = origLabel; btn.disabled = false; return; }
        pollScanStatus(jobId, (stats) => {
            btn.disabled = false; label.textContent = origLabel;
            if (!stats) { hideStatus(); return; }
            const total = stats.total || 0;
            const complete = stats.complete || 0;
            if (total === 0) showStatus('All file tags already imported');
            else showStatus(`Scanned ${total} songs - ${complete} already complete`);
            setTimeout(hideStatus, 5000);
            refreshMissingCount();
        });
    } catch (_) { label.textContent = origLabel; btn.disabled = false; hideStatus(); }
});

// ── Lookup ────────────────────────────────────────────────────────
// The standalone BPM/key, artist-image, and genre-enrichment scans were
// folded into this one lookup: metadata, cover art, genre fill, BPM/key
// detection, and artist-image fetching, with per-song fallbacks for
// songs that album-level search missed.

function fmtEstimate(sec) {
    sec = Math.max(0, Math.round(sec));
    if (sec < 60) return `${sec} sec`;
    const m = Math.round(sec / 60);
    if (m < 60) return `~${m} min`;
    const h = Math.floor(m / 60);
    const mm = m % 60;
    return mm ? `~${h} hr ${mm} min` : `~${h} hr`;
}

// Populate the BPM/key time estimate whenever the settings open.
document.addEventListener('open-settings', async () => {
    const el = $('bpm-key-estimate');
    if (!el) return;
    try {
        const raw = bridge.getBpmKeyEstimate();
        const json = (raw && typeof raw.then === 'function') ? await raw : raw;
        const est = JSON.parse(json || '{}');
        const songs = est.songs || 0;
        el.textContent = songs > 0
            ? `Detects BPM & musical key for ${songs} song${songs === 1 ? '' : 's'} — approx ${fmtEstimate(est.total_seconds || 0)}, runs in the background. Also used for improving Smart DJ.`
            : '';
    } catch (_) { el.textContent = ''; }
});

if ($('scan-lookup')) $('scan-lookup').addEventListener('click', async () => {
    const btn = $('scan-lookup');
    const label = btn.querySelector('span');
    const origLabel = label.textContent;
    btn.disabled = true;
    label.textContent = 'Looking up...';
    showStatus('Looking up metadata, BPM/key, and artist images...');
    try {
        const result = bridge.startLookupScan('full');
        const json = (result && typeof result.then === 'function') ? await result : result;
        const data = JSON.parse(json || '{}');
        const jobId = data.job_id;
        const scanOpts = {
            title: 'Lookup complete',
            body: (s) => {
                const total = s.total || 0;
                const added = s.added || 0;
                const missing = s.missing || 0;
                if (missing === 0) return `${total} songs verified complete`;
                return `${total} scanned - ${added} new, ${missing} need metadata`;
            },
            failTitle: 'Lookup failed',
            failStartBody: 'The lookup job failed to start.'
        };
        if (!jobId) { showStatus('Lookup failed to start'); _scanAlert(scanOpts.failTitle, scanOpts.failStartBody); label.textContent = origLabel; btn.disabled = false; return; }
        pollScanStatus(jobId, (stats) => {
            btn.disabled = false; label.textContent = origLabel;
            if (!stats) { hideStatus(); return; }
            const total = stats.total || 0;
            if (total === 0) showStatus('All songs already complete');
            else showStatus(`Looked up ${total} songs`);
            refreshMissingCount();
            setTimeout(hideStatus, 5000);
        }, scanOpts);
    } catch (_) { label.textContent = origLabel; btn.disabled = false; hideStatus(); }
});

if ($('library-write-metadata')) $('library-write-metadata').addEventListener('click', () => {
    const modal = $('metadata-write-modal');
    if (!modal) return;
    modal.style.display = 'flex';
    const write = (mode) => {
        modal.style.display = 'none';
        bridge.writeMetadataToFiles(mode);
        showStatus('Writing metadata to files in background...');
        setTimeout(() => hideStatus(), 4000);
    };
    $('metadata-write-cancel').onclick = () => { modal.style.display = 'none'; };
    $('metadata-write-missing').onclick = () => write('missing');
    $('metadata-write-all').onclick = () => write('all');
    closeOnOutsideClick(modal, () => { modal.style.display = 'none'; });
});


if ($('album-art-setting')) $('album-art-setting').addEventListener('change', async (e) => {
    const val = e.target.value;
    if (val === 'custom') {
        const path = await new Promise(resolve => {
            const p = bridge.pickFolder();
            resolve(p && typeof p.then === 'function' ? p : p);
        });
        if (path) {
            bridge.setAlbumArtCustomPath(path);
            config.set('album_art_custom_path', path);
            const span = $('album-art-custom-path');
            if (span) { span.textContent = path; span.style.display = ''; }
        } else {
            e.target.value = 'app';
        }
    } else {
        bridge.setAlbumArtSetting(val === 'alongside');
        config.set('album_art_alongside', val === 'alongside');
        config.set('album_art_custom_path', '');
        const span = $('album-art-custom-path');
        if (span) span.style.display = 'none';
    }
});

if ($('audiobook-add-folder')) $('audiobook-add-folder').addEventListener('click', async () => {
    const btn = $('audiobook-add-folder');
    btn.disabled = true;
    try {
        const path = await new Promise(resolve => {
            const p = bridge.pickFolder();
            resolve(p && typeof p.then === 'function' ? p : p);
        });
        if (path) {
            let roots = config.get('audiobook_folders', []);
            if (!roots.includes(path)) {
                roots.push(path);
                config.set('audiobook_folders', roots);
            }
            renderAudiobookFolders();
            btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Scanning...';
            btn.disabled = true;
            startAudiobookScanPoll();
            bridge.scanAudiobookFolder(path);
        }
    } catch (_) {}
});

if ($('audiobook-rescan-all')) $('audiobook-rescan-all').addEventListener('click', async () => {
    const btn = $('audiobook-rescan-all');
    btn.disabled = true;
    const icon = btn.querySelector('i');
    const originalClass = icon.className;
    icon.className = 'fas fa-spinner fa-spin';

    // Listen for scan completion
    const onDone = () => {
        icon.className = 'fas fa-check';
        if (window.__refreshAudiobooks) window.__refreshAudiobooks();
        renderAudiobookFolders();
        setTimeout(() => {
            icon.className = originalClass;
            btn.disabled = false;
        }, 2000);
        document.removeEventListener('audiobooks-changed', onDone);
    };
    document.addEventListener('audiobooks-changed', onDone);

    try {
        await bridge.scanAllAudiobookFolders();
    } catch (_) {
        icon.className = originalClass;
        btn.disabled = false;
        document.removeEventListener('audiobooks-changed', onDone);
    }
});

// ── Database Backup Buttons ──

let _pendingRestoreBtn = null;

function refreshBackupInfo() {
    const listEl = $('settings-backup-list');
    if (!listEl) return;
    try {
        const raw = bridge.getBackupDetails();
        const result = raw && typeof raw.then === 'function' ? raw : raw;
        Promise.resolve(result).then(r => {
            try {
                const details = JSON.parse(r || '[]');
                if (details.length === 0) {
                    listEl.innerHTML = '<span style="font-size: calc(12px + var(--font-offset)); color:var(--text-muted);">No backups yet - one will be created on the next startup</span>';
                    return;
                }
                listEl.innerHTML = '';
                for (const d of details) {
                    const date = new Date(d.mtime);
                    const age = Math.round((Date.now() - date.getTime()) / 60000);
                    const size = d.size >= 1024 * 1024 * 1024
                        ? `${(d.size / (1024 * 1024 * 1024)).toFixed(1)}GB`
                        : d.size >= 1024 * 1024
                            ? `${(d.size / (1024 * 1024)).toFixed(1)}MB`
                            : `${Math.max(1, Math.round(d.size / 1024))}KB`;
                    const ageStr = age < 1 ? 'just now' : age < 60 ? `${age}m ago` : `${Math.round(age / 60)}h ago`;
                    const slotLabel = d.slot === 'known_good' ? 'Known Good' : 'Latest Backup';
                    const healthDot = d.healthy
                        ? '<span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:#2ecc71; margin-right:6px;"></span>'
                        : '<span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:#e74c3c; margin-right:6px;"></span>';
                    const row = document.createElement('div');
                    row.style.cssText = 'display:flex; align-items:center; justify-content:space-between; padding:6px 10px; background:var(--bg-dark); border:1px solid var(--border); border-radius:4px; font-size: calc(12px + var(--font-offset));';
                    row.innerHTML = `
                        <span style="display:flex; align-items:center; color:var(--text-main);">${healthDot}<strong>${slotLabel}</strong> - ${ageStr} (${size})${d.healthy ? '' : ' - <span style="color:#e74c3c;">corrupt</span>'}</span>
                        ${d.healthy ? `<button class="settings-restore-slot" data-slot="${d.slot}" style="padding:3px 10px; background:var(--bg-panel); border:1px solid var(--border); border-radius:4px; color:var(--accent); cursor:pointer; font-size: calc(11px + var(--font-offset)); font-family:inherit;">Restore</button>` : ''}
                    `;
                    listEl.appendChild(row);
                }
                // Wire restore buttons
                listEl.querySelectorAll('.settings-restore-slot').forEach(btn => {
                    btn.addEventListener('click', () => {
                        const slot = btn.dataset.slot;
                        const msg = `Restore from ${slot === 'known_good' ? 'Known Good' : 'Latest Backup'}? This will replace your current app data and require restarting the application.`;
                        $('backup-confirm-title').textContent = 'Restore Backup';
                        $('backup-confirm-msg').textContent = msg;
                        $('backup-confirm-modal').onconfirm = () => {
                            _pendingRestoreBtn = btn;
                            btn.disabled = true;
                            btn.textContent = 'Restoring...';
                            const raw = bridge.restoreBackup(slot);
                            const result = raw && typeof raw.then === 'function' ? raw : raw;
                            Promise.resolve(result).then(r => {
                                try {
                                    const data = JSON.parse(r || '{}');
                                    if (data.started) return;
                                    _pendingRestoreBtn = null;
                                    btn.disabled = false;
                                    btn.textContent = 'Failed';
                                    btn.style.color = '#e74c3c';
                                    setTimeout(() => { btn.textContent = 'Restore'; btn.style.color = ''; }, 2000);
                                } catch (_) {
                                    _pendingRestoreBtn = null;
                                    btn.disabled = false;
                                    btn.textContent = 'Restore';
                                }
                            });
                        };
                        $('backup-confirm-modal').style.display = 'flex';
                    });
                });
            } catch (_) {
                listEl.innerHTML = '<span style="font-size: calc(12px + var(--font-offset)); color:var(--text-muted);">Error loading backups</span>';
            }
        });
    } catch (_) {
        listEl.innerHTML = '<span style="font-size: calc(12px + var(--font-offset)); color:var(--text-muted);">Error loading backups</span>';
    }
}

function refreshBackupDir() {
    const input = $('settings-backup-dir');
    if (!input) return;
    try {
        const raw = bridge.getBackupInfo();
        const result = raw && typeof raw.then === 'function' ? raw : raw;
        Promise.resolve(result).then(r => {
            try {
                const info = JSON.parse(r || '{}');
                if (info.backup_dir) input.value = info.backup_dir;
            } catch (_) {}
        });
    } catch (_) {}
}

const backupBrowseBtn = $('settings-backup-browse');
if (backupBrowseBtn) {
    backupBrowseBtn.addEventListener('click', async () => {
        const picked = await Promise.resolve(bridge.pickFolder());
        if (!picked) return;
        const path = String(picked);
        const input = $('settings-backup-dir');
        if (input) input.value = path;
        config.set('app_backup_dir', path);
        config.save();
    });
}

const backupNowBtn = $('settings-backup-now');
if (backupNowBtn) {
    backupNowBtn.addEventListener('click', () => {
        backupNowBtn.disabled = true;
        backupNowBtn.innerHTML = '<i class="fas fa-spinner fa-spin" style="margin-right:4px;"></i> Backing up...';
        try {
            const raw = bridge.createBackupNow();
            const result = raw && typeof raw.then === 'function' ? raw : raw;
            Promise.resolve(result).then(r => {
                let data = {};
                try { data = JSON.parse(r || '{}'); } catch (_) {}
                if (data.started) return;
                backupNowBtn.disabled = false;
                backupNowBtn.innerHTML = '<i class="fas fa-times" style="margin-right:4px;"></i> Failed';
                setTimeout(() => {
                    backupNowBtn.innerHTML = '<i class="fas fa-download" style="margin-right:4px;"></i> Backup Now';
                }, 2000);
            });
        } catch (_) {
            backupNowBtn.disabled = false;
            backupNowBtn.innerHTML = '<i class="fas fa-download" style="margin-right:4px;"></i> Backup Now';
        }
    });
}

const knownGoodBtn = $('settings-save-known-good');
if (knownGoodBtn) {
    knownGoodBtn.addEventListener('click', () => {
        $('backup-confirm-title').textContent = 'Save Known Good';
        $('backup-confirm-msg').textContent = 'Save all current app data as Known Good? This creates a permanent zip that won\'t be replaced by the daily backup.';
        $('backup-confirm-modal').onconfirm = () => {
            knownGoodBtn.disabled = true;
            knownGoodBtn.innerHTML = '<i class="fas fa-spinner fa-spin" style="margin-right:4px;"></i> Saving...';
            try {
                const raw = bridge.saveKnownGood();
                const result = raw && typeof raw.then === 'function' ? raw : raw;
                Promise.resolve(result).then(r => {
                    let data = {};
                    try { data = JSON.parse(r || '{}'); } catch (_) {}
                    if (data.started) return;
                    knownGoodBtn.disabled = false;
                    knownGoodBtn.innerHTML = '<i class="fas fa-times" style="margin-right:4px;"></i> Failed';
                    setTimeout(() => {
                        knownGoodBtn.innerHTML = '<i class="fas fa-shield" style="margin-right:4px;"></i> Save as Known Good';
                    }, 2000);
                });
            } catch (_) {
                knownGoodBtn.disabled = false;
                knownGoodBtn.innerHTML = '<i class="fas fa-shield" style="margin-right:4px;"></i> Save as Known Good';
            }
        };
        $('backup-confirm-modal').style.display = 'flex';
    });
}

// ── Backup Modal Wiring ──
$('backup-confirm-ok').onclick = () => {
    const modal = $('backup-confirm-modal');
    if (modal.onconfirm) modal.onconfirm();
    modal.style.display = 'none';
};
$('backup-confirm-cancel').onclick = () => $('backup-confirm-modal').style.display = 'none';
$('backup-confirm-close').onclick = () => $('backup-confirm-modal').style.display = 'none';
closeOnOutsideClick($('backup-confirm-modal'), () => $('backup-confirm-modal').style.display = 'none');

function finishBackupNow(ok) {
    if (!backupNowBtn) return;
    backupNowBtn.innerHTML = ok
        ? '<i class="fas fa-check" style="margin-right:4px;"></i> Done'
        : '<i class="fas fa-times" style="margin-right:4px;"></i> Failed';
    refreshBackupInfo();
    setTimeout(() => {
        backupNowBtn.disabled = false;
        backupNowBtn.innerHTML = '<i class="fas fa-download" style="margin-right:4px;"></i> Backup Now';
    }, 2000);
}

function finishKnownGood(ok) {
    if (!knownGoodBtn) return;
    knownGoodBtn.innerHTML = ok
        ? '<i class="fas fa-check" style="margin-right:4px;"></i> Saved'
        : '<i class="fas fa-times" style="margin-right:4px;"></i> Failed';
    refreshBackupInfo();
    setTimeout(() => {
        knownGoodBtn.disabled = false;
        knownGoodBtn.innerHTML = '<i class="fas fa-shield" style="margin-right:4px;"></i> Save as Known Good';
    }, 2000);
}

function finishRestore(ok) {
    const btn = _pendingRestoreBtn;
    _pendingRestoreBtn = null;
    if (!btn) return;
    if (ok) {
        btn.textContent = 'Done - restart required';
        btn.style.color = '#2ecc71';
        return;
    }
    btn.textContent = 'Failed';
    btn.style.color = '#e74c3c';
    setTimeout(() => {
        btn.disabled = false;
        btn.textContent = 'Restore';
        btn.style.color = '';
    }, 2000);
}

bridge.onAppBackupDone((job, json) => {
    let data = {};
    try { data = JSON.parse(json || '{}'); } catch (_) {}
    const ok = data.success === true;
    if (job === 'backup') finishBackupNow(ok);
    else if (job === 'known_good') finishKnownGood(ok);
    else if (job === 'restore') finishRestore(ok);
});

document.addEventListener('open-settings', () => {
    refreshBackupInfo();
    refreshBackupDir();
});
refreshBackupDir();
