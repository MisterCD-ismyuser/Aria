// ── Modal Close-on-Outside-Click Helper ──
//
// Closes a modal only when BOTH mousedown AND mouseup happen on the
// overlay background. Prevents accidental closes when the user starts
// a drag inside the modal and releases outside it (e.g. text selection).
//
// Usage: closeOnOutsideClick(modalElement, () => { modalElement.style.display = 'none'; });

export function closeOnOutsideClick(modal, closeFn) {
    if (!modal) return;
    let mouseDownOutside = false;
    modal.addEventListener('mousedown', (e) => {
        mouseDownOutside = (e.target === modal);
    });
    modal.addEventListener('click', (e) => {
        if (mouseDownOutside && e.target === modal) closeFn();
    });
}
