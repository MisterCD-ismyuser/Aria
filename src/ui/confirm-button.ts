// ── Double-click confirmation helper for destructive button actions ──
//
// Wraps a button click handler with a two-click confirm pattern:
//   1. First click: change the button text to "Are you sure?" and show a
//      warning message element positioned just below the button. Auto-revert
//      after a timeout (5 seconds by default).
//   2. Second click within the timeout: run the actual action callback.
//
// If the timeout elapses without a second click, the state reverts and
// the user must click again from scratch.
//
// The warning is appended to document.body and uses position: fixed so it
// can never be clipped by ancestor overflow:hidden/auto scroll containers.
//
// Usage:
//   const btn = document.getElementById('my-button')!;
//   withDoubleClickConfirm(btn, 'This will overwrite the file.', async () => {
//     await doTheThing();
//   });

const DEFAULT_TIMEOUT_MS = 5000;
const CONFIRMING_TEXT = 'Are you sure?';

export function withDoubleClickConfirm(
    btn: HTMLElement,
    warningHtml: string,
    onConfirm: () => void | Promise<void>,
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
): void {
    if (!btn) return;

    // Snapshot the original button label on first run; reuse on revert.
    const originalHtml = btn.dataset.originalHtml ?? btn.innerHTML;
    btn.dataset.originalHtml = originalHtml;

    let timeoutId: number | null = null;
    let busy = false;
    let msg: HTMLElement | null = null;

    function positionWarning(): void {
        if (!msg) return;
        const rect = btn.getBoundingClientRect();
        // Position the warning just below the button, horizontally centered.
        // The CSS uses position: fixed, so these are viewport coordinates.
        msg.style.left = `${rect.left + rect.width / 2}px`;
        msg.style.top = `${rect.bottom + 8}px`;
    }

    function showWarning(): void {
        btn.innerHTML = CONFIRMING_TEXT;
        btn.classList.add('metadata-overwrite-confirming');

        if (!msg) {
            msg = document.createElement('div');
            msg.className = 'metadata-overwrite-confirm';
            // Append to body so no ancestor can clip us.
            document.body.appendChild(msg);
        }
        msg.innerHTML = warningHtml;
        positionWarning();
        msg.style.display = 'block';
    }

    function revert(): void {
        btn.innerHTML = originalHtml;
        btn.classList.remove('metadata-overwrite-confirming');
        if (msg) msg.style.display = 'none';
    }

    btn.addEventListener('click', (e) => {
        if (busy) return;
        e.preventDefault();
        e.stopPropagation();

        if (btn.classList.contains('metadata-overwrite-confirming')) {
            // Second click within the window - fire the action.
            if (timeoutId !== null) {
                clearTimeout(timeoutId);
                timeoutId = null;
            }
            busy = true;
            revert();
            const result = onConfirm();
            if (result && typeof (result as Promise<void>).then === 'function') {
                (result as Promise<void>).finally(() => { busy = false; });
            } else {
                busy = false;
            }
            return;
        }

        // First click - show the warning and arm the timeout.
        showWarning();
        // Re-position on the next frame in case the layout shifted
        // (e.g. font swap, lazy rendering).
        requestAnimationFrame(positionWarning);
        timeoutId = window.setTimeout(() => {
            timeoutId = null;
            revert();
        }, timeoutMs);
    });
}
