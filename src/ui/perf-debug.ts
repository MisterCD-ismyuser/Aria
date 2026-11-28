// Temporary navigation/main-thread timing instrumentation.

function labelFor(target: EventTarget | null): string {
    const el = target as HTMLElement | null;
    const nav = el?.closest<HTMLElement>('.library-nav-item');
    if (!nav) return '';
    return nav.dataset.section || nav.textContent?.trim() || 'unknown';
}

document.addEventListener('click', (event) => {
    const label = labelFor(event.target);
    if (!label) return;
    const started = performance.now();
    console.log(`[aria-player][NavPerf] click ${label}`);
    requestAnimationFrame(() => {
        const firstFrame = performance.now();
        setTimeout(() => {
            const afterPaint = performance.now();
            requestAnimationFrame(() => {
                const secondFrame = performance.now();
                console.log(
                    `[aria-player][NavPerf] click ${label} freed: ` +
                    `firstFrame=${(firstFrame - started).toFixed(1)}ms ` +
                    `afterPaint=${(afterPaint - started).toFixed(1)}ms ` +
                    `secondFrame=${(secondFrame - started).toFixed(1)}ms`
                );
            });
        }, 0);
    });
}, true);

try {
    const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
            if (entry.duration < 50) continue;
            console.log(
                `[aria-player][LongTask] duration=${entry.duration.toFixed(1)}ms ` +
                `start=${entry.startTime.toFixed(1)}ms name=${entry.name}`
            );
        }
    });
    observer.observe({ type: 'longtask', buffered: true });
} catch (error) {
    console.log('[aria-player][LongTask] unavailable', error);
}
