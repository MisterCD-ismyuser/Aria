// ── Player Store (synchronous re-export shim) ──
//
// Vite handles .ts files with native ESM, but some JS code in the
// project needs a synchronous import path. This shim re-exports the same
// store, so code can `import { getState } from './src/player-store.js'`.

export {
  getState,
  setState,
  subscribe,
  reset,
} from "./player/store.ts";
