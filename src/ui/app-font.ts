// Shared app-font selection. Techna Sans is bundled locally and is the default.

export const DEFAULT_APP_FONT = 'techna';
export const DEFAULT_APP_FONT_LABEL = 'Techna Sans';

const SYSTEM_STACK = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

const LEGACY_BUNDLED_FONTS = new Set(['cashmarket', 'identidad']);

export function normalizeAppFont(value: string | null | undefined): string {
  if (!value || LEGACY_BUNDLED_FONTS.has(value)) return DEFAULT_APP_FONT;
  return value;
}

export function appFontStack(value: string | null | undefined): string {
  const normalized = normalizeAppFont(value);
  if (normalized === DEFAULT_APP_FONT) {
    return `'Techna Sans', ${SYSTEM_STACK}`;
  }
  if (normalized === 'default') return SYSTEM_STACK;
  return `'${normalized.replace(/-/g, ' ')}', sans-serif`;
}

export function appFontLabel(value: string | null | undefined): string {
  const normalized = normalizeAppFont(value);
  if (normalized === DEFAULT_APP_FONT) return DEFAULT_APP_FONT_LABEL;
  if (normalized === 'default') return 'System Default';
  return normalized.replace(/-/g, ' ');
}

export function applyAppFont(value: string | null | undefined): void {
  const stack = appFontStack(value);
  document.documentElement.style.setProperty('--app-font', stack);
  document.body.style.fontFamily = stack;
}
