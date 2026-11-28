// ── Custom Scrollbar ──
//
// Qt WebEngine doesn't support ::-webkit-scrollbar. Renders a custom one
// with hover/active accent colors. Uses position:fixed with bounding rect
// when mounted to document.body, or position:absolute when mounted to a
// parent container. Usage:
//   applyScrollbar(document.getElementById('my-container'));
//   applyScrollbar(container, parent);  // for modals/overlays

export function applyScrollbar(container, parent, offsetX = 0, extraClass = '') {
  if (!container) return;

  // Hide native scrollbar
  container.style.scrollbarWidth = 'none';
  container.style.setProperty('-ms-overflow-style', 'none');

  const track = document.createElement('div');
  const thumb = document.createElement('div');
  thumb.className = 'aria-scrollbar-thumb';
  track.appendChild(thumb);

  const mount = parent || document.body;
  const baseClass = parent ? 'aria-scrollbar aria-scrollbar-inline' : 'aria-scrollbar';
  track.className = extraClass ? baseClass + ' ' + extraClass : baseClass;
  if (parent) {
    container.style.position = 'relative';
  }
  mount.appendChild(track);

  let dragging = false;
  let startY = 0;
  let startScroll = 0;
  let _scrollTimer = null;
  let _debugCount = 0;

  function flashThumb() {
    thumb.classList.add('active');
    if (_scrollTimer) clearTimeout(_scrollTimer);
    _scrollTimer = setTimeout(() => thumb.classList.remove('active'), 400);
  }

  function sync() {
    _debugCount++;
    const debug = _debugCount <= 40 || _debugCount % 20 === 0;
    if (container.offsetWidth === 0 && container.offsetHeight === 0) {
      track.style.display = 'none';
      if (debug) console.log('[aria-player][Scrollbar] sync hidden', container.id || container.className, _debugCount);
      return;
    }
    const ch = container.clientHeight;
    const sh = container.scrollHeight;
    const st = container.scrollTop;
    if (debug) {
      console.log('[aria-player][Scrollbar] sync', container.id || container.className,
        { ch, sh, st, count: _debugCount });
    }

    if (!ch || sh <= ch) {
      track.style.display = 'none';
      return;
    }

    const ratio = ch / sh;
    const thumbH = Math.max(24, ratio * ch);
    const maxScroll = sh - ch;

    track.style.display = '';

    if (parent) {
      track.style.height = ch + 'px';
    } else {
      const r = container.getBoundingClientRect();
      track.style.top = r.top + 'px';
      track.style.left = (r.right - 8 + offsetX) + 'px';
      track.style.height = ch + 'px';
    }

    const maxTop = ch - thumbH;
    const top = maxScroll > 0 ? (st / maxScroll) * maxTop : 0;
    thumb.style.height = thumbH + 'px';
    thumb.style.top = Math.round(top) + 'px';
  }

  function onThumbDown(e) {
    if (e.button !== 0) return;
    dragging = true;
    startY = e.clientY;
    startScroll = container.scrollTop;
    thumb.classList.add('active');
    document.body.style.userSelect = 'none';
    e.preventDefault();
  }

  function onTrackClick(e) {
    if (e.target === thumb || e.button !== 0) return;
    const ch = container.clientHeight;
    const sh = container.scrollHeight;
    const thumbH = parseFloat(thumb.style.height) || 24;
    const maxScroll = sh - ch;
    const bodyH = ch;
    const maxTop = bodyH - thumbH;
    const rect = track.getBoundingClientRect();
    const clickY = e.clientY - rect.top;
    const ratio = Math.max(0, Math.min(1, (clickY - thumbH / 2) / maxTop));
    container.scrollTop = Math.round(ratio * maxScroll);
  }

  function onMove(e) {
    if (!dragging) return;
    const ch = container.clientHeight;
    const sh = container.scrollHeight;
    const thumbH = parseFloat(thumb.style.height) || 24;
    const maxScroll = sh - ch;
    const bodyH = ch;
    const maxTop = bodyH - thumbH;
    const dy = e.clientY - startY;
    const st = maxTop > 0 ? startScroll + (dy / maxTop) * maxScroll : 0;
    container.scrollTop = Math.max(0, Math.min(maxScroll, Math.round(st)));
  }

  function onUp() {
    if (dragging) {
      dragging = false;
      thumb.classList.remove('active');
      document.body.style.userSelect = '';
    }
  }

  const onScroll = () => { sync(); if (!dragging) flashThumb(); };
  const onResize = () => sync();
  thumb.addEventListener('mousedown', onThumbDown);
  track.addEventListener('mousedown', onTrackClick);
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
  container.addEventListener('scroll', onScroll);
  window.addEventListener('resize', onResize);

  // Initial sync after layout
  requestAnimationFrame(() => { sync(); requestAnimationFrame(sync); });

  // Re-sync on content mutations
  const mutObs = new MutationObserver(() => sync());
  mutObs.observe(container, { childList: true, subtree: true });

  // Re-sync when container becomes visible or resizes
  const resizeObs = new ResizeObserver(() => sync());
  resizeObs.observe(container);

  // Re-sync when ancestors change class (e.g. panel slide transitions)
  let _ancFrame = 0;
  function ancestorSync() {
    sync();
    if (++_ancFrame < 20) requestAnimationFrame(ancestorSync);
  }
  const ancestorObs = new MutationObserver(() => { _ancFrame = 0; ancestorSync(); });
  let anc = container.parentElement;
  for (let i = 0; i < 5 && anc && anc !== document.body; i++) {
    ancestorObs.observe(anc, { attributes: true, attributeFilter: ['class'] });
    anc = anc.parentElement;
  }

  return { track, mutObs, resizeObs, ancestorObs, destroy() {
    thumb.removeEventListener('mousedown', onThumbDown);
    track.removeEventListener('mousedown', onTrackClick);
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    container.removeEventListener('scroll', onScroll);
    window.removeEventListener('resize', onResize);
    track.remove();
    mutObs.disconnect();
    resizeObs.disconnect();
    ancestorObs.disconnect();
    container.style.scrollbarWidth = '';
    if (parent) container.style.position = '';
  }};
}
