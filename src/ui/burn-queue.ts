export type BurnQueueIntent =
  | { kind: "songs"; songs: any[] }
  | { kind: "artist"; artist: string }
  | { kind: "album"; album: string; artist: string };

let _pending: BurnQueueIntent[] = [];

export function sendToBurnQueue(intent: BurnQueueIntent): void {
  _pending.push(intent);
  if (window.location.hash.startsWith("#/discs")) {
    window.dispatchEvent(new CustomEvent("aria:burn-queue"));
  } else {
    window.location.hash = "#/discs";
  }
}

export function takePendingBurnIntents(): BurnQueueIntent[] {
  const pending = _pending;
  _pending = [];
  return pending;
}

export function hasPendingBurnIntents(): boolean {
  return _pending.length > 0;
}
