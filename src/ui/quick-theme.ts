import * as config from '../../config.js';
import {
    applyThemeImmediate,
    CUSTOM_THEME_KEY,
    lightenHex,
    rgbToHex,
} from '../../theme.js';

function normalizeHex(value: string, fallback: string): string {
    let hex = String(value || '').trim();
    if (!hex.startsWith('#')) hex = '#' + hex;
    if (/^#[0-9a-fA-F]{3}$/.test(hex)) {
        hex = '#' + hex.slice(1).split('').map(ch => ch + ch).join('');
    }
    return /^#[0-9a-fA-F]{6}$/.test(hex) ? hex.toLowerCase() : fallback;
}

function hexToRgb(hex: string): [number, number, number] {
    const h = normalizeHex(hex, '#000000').slice(1);
    return [
        parseInt(h.slice(0, 2), 16),
        parseInt(h.slice(2, 4), 16),
        parseInt(h.slice(4, 6), 16),
    ];
}

function rgbToHexLocal(r: number, g: number, b: number): string {
    return '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

function mix(a: string, b: string, amount: number): string {
    const ar = hexToRgb(a);
    const br = hexToRgb(b);
    return rgbToHexLocal(
        ar[0] + (br[0] - ar[0]) * amount,
        ar[1] + (br[1] - ar[1]) * amount,
        ar[2] + (br[2] - ar[2]) * amount,
    );
}

function luminance(hex: string): number {
    const [r, g, b] = hexToRgb(hex).map(v => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function shiftHue(hex: string, degrees: number, fallback: string): string {
    const [r, g, b] = hexToRgb(hex).map(v => v / 255);
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    const d = max - min;
    if (d === 0) return fallback;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h = 0;
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = ((h / 6 + degrees / 360) % 1 + 1) % 1;
    const hue2rgb = (p: number, q: number, t: number) => {
        if (t < 0) t += 1;
        if (t > 1) t -= 1;
        if (t < 1 / 6) return p + (q - p) * 6 * t;
        if (t < 1 / 2) return q;
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
        return p;
    };
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    return rgbToHexLocal(hue2rgb(p, q, h + 1 / 3) * 255, hue2rgb(p, q, h) * 255, hue2rgb(p, q, h - 1 / 3) * 255);
}

export function deriveQuickTheme(background: string, accentColor: string): Record<string, string> {
    const bg = normalizeHex(background, '#0f0f11');
    const accent = normalizeHex(accentColor, '#66b3ff');
    const isDark = luminance(bg) < 0.45;
    const panel = mix(bg, isDark ? '#ffffff' : '#000000', isDark ? 0.08 : 0.055);
    const text = isDark ? '#f5f7fa' : '#16171a';
    const muted = mix(text, panel, 0.48);
    const border = mix(panel, text, 0.18);
    const wordBg = mix(panel, border, 0.55);
    const wordBorder = mix(border, panel, 0.25);
    return {
        '--bg-dark': bg,
        '--bg-panel': panel,
        '--accent': accent,
        '--accent-hover': lightenHex(accent, 0.2),
        '--text-main': text,
        '--text-muted': muted,
        '--border': border,
        '--word-highlight': accent,
        '--bg-highlight': shiftHue(accent, 38, isDark ? '#8a60ff' : '#7c25ff'),
        '--text-shadow': isDark ? '0 1px 2px rgba(0,0,0,0.5)' : 'none',
        '--word-bg': wordBg,
        '--word-border': wordBorder,
    };
}

export function applyQuickCustomTheme(background: string, accentColor: string): void {
    const vars = deriveQuickTheme(background, accentColor);
    config.set(CUSTOM_THEME_KEY, vars);
    applyThemeImmediate('custom');
}

export function currentThemeColors(): { background: string; accent: string } {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    return {
        background: rgbToHex(style.getPropertyValue('--bg-dark').trim()) || '#0f0f11',
        accent: rgbToHex(style.getPropertyValue('--accent').trim()) || '#66b3ff',
    };
}
