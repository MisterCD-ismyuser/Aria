// ── Console → Terminal Bridge ──
// Forward aria-player-tagged console.log calls to the Python terminal
// via the QWebChannel debug_log signal. This module is imported by
// app.js for its side effects: it patches console.log to forward any
// message containing [aria-player] to bridge.jsLog, which buffers
// internally until the bridge is ready.

import * as bridge from './bridge.js';

bridge.initJsLogBridge();

(function installConsoleBridge() {
    const orig = console.log;
    console.log = function (...args) {
        orig.apply(console, args);
        try {
            const parts = args.map((a) =>
                typeof a === 'string'
                    ? a
                    : (() => { try { return JSON.stringify(a); } catch (_) { return String(a); } })()
            );
            const msg = parts.join(' ');
            if (msg.indexOf('[aria-player]') === -1 && msg.indexOf('[Lyrics Debug]') === -1) return;
            bridge.jsLog(msg);
        } catch (_) {}
    };
})();
