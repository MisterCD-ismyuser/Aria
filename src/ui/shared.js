export function escHtml(s) {
    const div = document.createElement('div');
    div.textContent = s;
    return div.innerHTML;
}

export function formatDuration(ms) {
    if (!ms) return '0:00';
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) {
        return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Build a /local URL for a file path, properly encoding special characters.
 * encodeURI() does NOT encode # (fragment identifier), so paths with #
 * get truncated by the browser. This function also encodes # to %23.
 */
export function localUrl(filePath) {
    if (!filePath) return '';
    const prefix = filePath.startsWith('/') ? '/local' : '/local/';
    // Static demo builds set __ARIA_LOCAL_BASE__ so /local URLs resolve under
    // the demo directory instead of the site root. The desktop app leaves it
    // undefined and keeps the original absolute paths.
    const rawBase = (typeof window !== 'undefined' && window.__ARIA_LOCAL_BASE__) || '';
    const base = rawBase && rawBase.endsWith('/') ? rawBase.slice(0, -1) : rawBase;
    return base + prefix + encodeURI(filePath).replace(/#/g, '%23');
}

/** Like localUrl, but appends the cover's file mtime so browsers can cache
 *  the image indefinitely while still refreshing when the file changes. */
export function localUrlVersioned(filePath, version) {
    const base = localUrl(filePath);
    if (!base || version === undefined || version === null || version === '') return base;
    return base + (base.includes('?') ? '&' : '?') + 'v=' + encodeURIComponent(String(version));
}
