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
    return prefix + encodeURI(filePath).replace(/#/g, '%23');
}
