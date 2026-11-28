// ── Volume icons ──
// 4-tier volume glyphs built from the artwork in icons/Volume_*.svg.
// Embedded inline as SVG with fill="currentColor" so they tint with the
// wrapper's color (including hover), sized 1em to scale with font-size.

const VIEWBOX = "0 0 400 400";

// Speaker body (shared by all tiers).
const SPEAKER =
  "M 163.913 18.696 C 157.391 16.087 150.435 17.392 145.217 22.609 " +
  "L 59.565 108.696 L 17.391 108.696 C 7.826 108.696 0 116.522 0 126.087 " +
  "L 0 273.913 C 0 283.478 7.826 291.304 17.391 291.304 L 60 291.304 " +
  "L 145.652 377.391 C 149.13 380.869 153.478 382.608 157.826 382.608 " +
  "C 160 382.608 161.739 382.173 163.913 381.304 " +
  "C 170.435 378.695 173.913 372.174 173.913 365.217 L 173.913 34.783 " +
  "C 173.913 27.826 170.435 21.305 163.913 18.696 Z";

// Waves, inner → outer.
const WAVE_INNER =
  "M 231.304 273.479 C 227.826 277.392 223.043 279.131 218.261 279.131 " +
  "C 214.348 279.131 210 277.827 206.522 274.783 " +
  "C 199.565 268.261 198.696 257.392 205.218 250.435 " +
  "C 248.696 201.739 209.566 154.783 205.218 149.565 " +
  "C 198.696 142.174 199.566 131.304 206.522 125.217 " +
  "C 213.479 118.695 224.783 119.565 230.87 126.521 " +
  "C 253.913 151.738 283.479 215.217 231.305 273.478";

const WAVE_MID =
  "M 283.914 320 C 280.436 323.913 275.653 325.652 270.871 325.652 " +
  "C 266.958 325.652 262.61 324.348 259.132 321.304 " +
  "C 252.175 314.782 251.306 303.913 257.828 296.956 " +
  "C 343.48 200.869 261.306 106.956 257.828 103.043 " +
  "C 251.306 95.652 252.176 84.782 259.132 78.26 " +
  "C 266.088 71.738 277.393 72.608 283.915 79.564 " +
  "C 284.785 80.868 390.002 201.303 283.915 319.999";

const WAVE_OUTER =
  "M 338.698 355.216 C 335.22 359.129 330.437 360.868 325.655 360.868 " +
  "C 321.742 360.868 317.394 359.564 313.916 356.52 " +
  "C 306.959 349.998 306.09 339.129 312.612 332.172 " +
  "C 361.308 277.389 376.525 216.52 356.96 151.737 " +
  "C 342.177 102.172 313.047 69.128 312.612 68.694 " +
  "C 306.09 61.737 306.96 50.433 313.916 44.346 " +
  "C 320.873 37.824 332.177 38.694 338.699 45.65 " +
  "C 340.003 46.52 475.656 201.737 338.699 355.215";

// Mute X - two crossing rounded strokes (the source SVG used a <text> glyph
// with the unbundled "Crewniverse" font, which can't render reliably).
const MUTE_X =
  'M 235 150 L 345 260 M 345 150 L 235 260';

/** Map a volume (0..1) to an icon tier: 0=mute, 1=low, 2=mid, 3=full. */
export function volumeTier(volume: number): number {
  if (volume <= 0) return 0;
  if (volume < 1 / 3) return 1;
  if (volume < 2 / 3) return 2;
  return 3;
}

/** Build an inline SVG for the given tier (0=mute, 1=low, 2=mid, 3=full). */
export function volumeIconSvg(tier: number): string {
  const waves = [WAVE_INNER, WAVE_MID, WAVE_OUTER]
    .slice(0, Math.max(0, Math.min(3, tier)))
    .map(d => `<path d="${d}"/>`)
    .join('');
  const extra = tier >= 1
    ? waves
    : `<path d="${MUTE_X}" fill="none" stroke="currentColor" stroke-width="34" stroke-linecap="round"/>`;

  return `<svg viewBox="${VIEWBOX}" width="1em" height="1em" fill="currentColor" aria-hidden="true">`
    + `<path d="${SPEAKER}"/>${extra}</svg>`;
}
