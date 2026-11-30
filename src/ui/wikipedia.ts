import * as bridge from '../../bridge.js';

export interface WikiSearchResult {
    title: string;
    snippet: string;
    url: string;
    lang: string;
}

export interface WikiSummary {
    title: string;
    extract: string;
    url: string;
    lang: string;
}

export function parseWikipediaUrl(input: string): { lang: string; title: string } | null {
    const text = (input || '').trim();
    if (!/^https?:\/\//i.test(text)) return null;
    let url: URL;
    try {
        url = new URL(text);
    } catch {
        return null;
    }
    const host = url.hostname.toLowerCase();
    if (host !== 'wikipedia.org' && !host.endsWith('.wikipedia.org')) return null;
    const parts = host.split('.');
    const lang = parts.length > 1 && parts[0] !== 'www' && parts[0] !== 'm' ? parts[0] : 'en';
    let title = '';
    if (url.pathname.startsWith('/wiki/')) {
        title = url.pathname.slice('/wiki/'.length);
    } else if (url.pathname === '/w/index.php') {
        title = url.searchParams.get('title') || '';
    }
    if (!title || /^(special|file|category|help|portal|talk):/i.test(decodeURIComponent(title))) {
        return null;
    }
    try {
        title = decodeURIComponent(title).replace(/_/g, ' ');
    } catch {
        return null;
    }
    return { lang, title };
}

export async function searchWikipedia(query: string, lang = 'en'): Promise<WikiSearchResult[]> {
    const url = parseWikipediaUrl(query);
    if (url) {
        return [{ title: url.title, snippet: 'Pasted Wikipedia link', url: query, lang: url.lang }];
    }
    try {
        const raw = await bridge.wikipediaSearch(query, lang);
        const data = JSON.parse(String(raw || '[]'));
        if (!Array.isArray(data) || data.length < 4) return [];
        const titles = data[1] || [];
        const snippets = data[2] || [];
        const urls = data[3] || [];
        return titles.map((title: string, i: number) => ({
            title,
            snippet: snippets[i] || '',
            url: urls[i] || '',
            lang,
        }));
    } catch {
        return [];
    }
}

export async function loadWikipediaSummary(title: string, lang = 'en'): Promise<WikiSummary | null> {
    try {
        const raw = await bridge.wikipediaExtract(title, lang);
        const data = JSON.parse(String(raw || 'null'));
        if (!data || !data.extract) return null;
        return {
            title: data.title || title,
            extract: data.extract,
            url: data.url || '',
            lang,
        };
    } catch {
        return null;
    }
}
