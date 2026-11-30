import * as bridge from '../../bridge.js';

let _menu = null;

export function showContextMenu(items, x, y) {
    hideContextMenu();

    _menu = document.createElement('div');
    _menu.className = 'aria-context-menu';
    _menu.style.cssText = `position:fixed; left:${x}px; top:${y}px; z-index:100000;`;

    for (const item of items) {
        if (item.separator) {
            const sep = document.createElement('div');
            sep.style.cssText = 'height:1px; background:var(--border); margin:4px 0;';
            _menu.appendChild(sep);
            continue;
        }
        const el = document.createElement('div');
        el.className = 'aria-context-item' + (item.submenu ? ' has-submenu' : '') + (item.disabled ? ' aria-context-item-disabled' : '');
        const arrow = item.submenu ? '<i class="fas fa-chevron-right" style="margin-left:12px; font-size:10px; opacity:0.6;"></i>' : '';
        el.innerHTML = (item.icon
            ? `<i class="${item.icon}" style="margin-right:8px; width:14px; text-align:center;"></i>${item.label}`
            : item.label) + arrow;
        if (!item.disabled) {
            el.addEventListener('click', (e) => {
                e.stopPropagation();
                hideContextMenu();
                if (item.action) item.action();
            });
        }
        if (item.submenu) {
            const sub = document.createElement('div');
            sub.className = 'aria-context-menu aria-context-submenu';
            sub.style.display = 'none';
            for (const sitem of item.submenu) {
                if (sitem.separator) {
                    const sep = document.createElement('div');
                    sep.style.cssText = 'height:1px; background:var(--border); margin:4px 0;';
                    sub.appendChild(sep);
                    continue;
                }
                const sel = document.createElement('div');
                sel.className = 'aria-context-item';
                sel.innerHTML = sitem.icon
                    ? `<i class="${sitem.icon}" style="margin-right:8px; width:14px; text-align:center;"></i>${sitem.label}`
                    : sitem.label;
                sel.addEventListener('click', (e2) => {
                    e2.stopPropagation();
                    hideContextMenu();
                    if (sitem.action) sitem.action();
                });
                sub.appendChild(sel);
            }
            el.appendChild(sub);
            el.addEventListener('mouseenter', () => {
                sub.style.display = 'block';
                const r = sub.getBoundingClientRect();
                if (r.right > window.innerWidth) sub.style.left = 'auto', sub.style.right = '100%';
                if (r.bottom > window.innerHeight) sub.style.top = 'auto', sub.style.bottom = '0';
            });
            el.addEventListener('mouseleave', () => { sub.style.display = 'none'; });
        }
        _menu.appendChild(el);
    }

    document.body.appendChild(_menu);
    document.addEventListener('click', hideContextMenu, { once: true });
    document.addEventListener('keydown', onKeyDown, { once: true });

    // Keep menu in viewport
    const r = _menu.getBoundingClientRect();
    if (r.right > window.innerWidth) _menu.style.left = (x - r.width) + 'px';
    if (r.bottom > window.innerHeight) _menu.style.top = (y - r.height) + 'px';
}

function onKeyDown(e) {
    if (e.key === 'Escape') hideContextMenu();
}

export function hideContextMenu() {
    if (_menu) {
        _menu.remove();
        _menu = null;
    }
    document.removeEventListener('keydown', onKeyDown);
}

function editableTarget(target) {
    const el = target && target.closest ? target.closest('input, textarea') : null;
    if (!el || el.disabled) return null;
    if (el.tagName === 'INPUT') {
        const type = (el.getAttribute('type') || 'text').toLowerCase();
        if (!['text', 'search', 'url', 'tel', 'email', 'password', 'number'].includes(type)) return null;
    }
    return el;
}

function selectionRange(el) {
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : 0;
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : el.value.length;
    return [start, end];
}

function replaceSelection(el, start, end, text) {
    el.focus();
    try {
        el.setRangeText(text, start, end, 'end');
    } catch {
        el.value = el.value.slice(0, start) + text + el.value.slice(end);
        try { el.selectionStart = el.selectionEnd = start + text.length; } catch {}
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function copySelection(el, start, end) {
    const text = el.value.slice(start, end);
    if (!text) return;
    await bridge.clipboardWriteText(text);
    el.focus();
}

async function cutSelection(el, start, end) {
    const text = el.value.slice(start, end);
    if (!text) return;
    await bridge.clipboardWriteText(text);
    replaceSelection(el, start, end, '');
}

async function pasteClipboard(el, start, end) {
    const text = await bridge.clipboardReadText();
    if (!text) return;
    replaceSelection(el, start, end, text);
}

document.addEventListener('contextmenu', (e) => {
    const el = editableTarget(e.target);
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    const [start, end] = selectionRange(el);
    const hasSelection = end > start;
    const readOnly = !!el.readOnly;
    showContextMenu([
        { label: 'Cut', icon: 'fas fa-cut', disabled: readOnly || !hasSelection, action: () => cutSelection(el, start, end) },
        { label: 'Copy', icon: 'fas fa-copy', disabled: !hasSelection, action: () => copySelection(el, start, end) },
        { label: 'Paste', icon: 'fas fa-paste', disabled: readOnly || !bridge.isReady(), action: () => pasteClipboard(el, start, end) },
        { separator: true },
        { label: 'Select All', icon: 'fas fa-i-cursor', action: () => el.select() },
    ], e.clientX, e.clientY);
}, true);
