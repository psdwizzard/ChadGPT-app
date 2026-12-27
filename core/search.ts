// Project search: full text over title / synopsis / body / tags / notes, plus filters like
// `type:quest status:draft tag:act1 label:"main story"`. Pure, runs in the renderer.
import MiniSearch from 'minisearch';
import type { DocMeta } from './types';

export type SearchDoc = { path: string; meta: DocMeta; body: string };
export type SearchHit = { path: string; title: string; type: string; status?: string; snippet: string; score: number };

const FILTER_KEYS = ['type', 'status', 'tag', 'label', 'in'] as const;
type FilterKey = (typeof FILTER_KEYS)[number];

export function parseQuery(q: string): { text: string; filters: Partial<Record<FilterKey, string[]>> } {
  const filters: Partial<Record<FilterKey, string[]>> = {};
  const text = q
    .replace(/\b(type|status|tag|label|in):(?:"([^"]+)"|(\S+))/gi, (_m, k: string, quoted: string, bare: string) => {
      const key = k.toLowerCase() as FilterKey;
      (filters[key] ??= []).push((quoted ?? bare).toLowerCase());
      return ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
  return { text, filters };
}

const lc = (v: unknown) => String(v ?? '').toLowerCase();
/** Plain text for search. Snippets drop dialogue commands (`<<set …>>`); the index keeps their
 *  words (only the brackets go) so variable names stay searchable. */
export const plainSearchText = (md: string, { keepCommands = false } = {}) =>
  md
    .replace(/<<([\s\S]*?)>>/g, (_m, inner: string) => (keepCommands ? ` ${inner} ` : ' '))
    .replace(/\\?\[\\?\[([^\]\n]+?)\\?\]\\?\]/g, (_match, target: string) => {
      const [title, ...label] = target.split('|');
      return (label.join('|').trim() || title.trim());
    })
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/&nbsp;/g, ' ')
    .replace(/[#>*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Straight and curly quotes are the same to someone searching. Never changes the length. */
export const plainQuotes = (text: string) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
/** Finds words that start with the term, so "Ted" does not match "started". */
export const wordFinder = (terms: string[]) =>
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'giu');

/** `n` counts matches on the page from 0, to find the same one again in the editor. */
export type Passage = { before: string; match: string; after: string; n: number };
export type PageHit = { path: string; total: number; terms: string[]; passages: Passage[] };

// Stripping the Markdown is the slow part, and most pages are the same from one keystroke to the next.
const pageText = new WeakMap<SearchDoc, { text: string; about: string }>();
const ABOUT = ['title', 'synopsis', 'role', 'date', 'tags', 'love_interests', 'allies', 'relationships', 'notes'];

/** Every page with all the words, and the lines they are in. Pages named after them come first, the rest stay in order. */
export function findPages(docs: SearchDoc[], query: string, shown = 3): PageHit[] {
  const phrase = plainQuotes(query).replace(/\s+/g, ' ').trim();
  if (!phrase) return [];
  const words = phrase.split(' ').map((w) => wordFinder([w]));
  const whole = wordFinder([phrase]);
  const hits: (PageHit & { named: boolean })[] = [];
  for (const d of docs) {
    let page = pageText.get(d);
    if (!page) pageText.set(d, page = { text: plainQuotes(plainSearchText(d.body)), about: plainQuotes(ABOUT.map((k) => d.meta[k] ?? '').flat().join('\n')) });
    const { text, about } = page;
    if (!words.every((w) => text.search(w) >= 0 || about.search(w) >= 0)) continue;
    const terms = text.search(whole) >= 0 ? [phrase] : phrase.split(' ');
    const passages: Passage[] = [];
    let total = 0;
    for (const m of text.matchAll(wordFinder(terms))) {
      if (total < shown) {
        const end = m.index + m[0].length;
        passages.push({ n: total, match: m[0],
          before: (m.index > 60 ? '…' : '') + text.slice(Math.max(0, m.index - 60), m.index), after: text.slice(end, end + 90) + (end + 90 < text.length ? '…' : '') });
      }
      total++;
    }
    hits.push({ path: d.path, total, terms, passages, named: words.every((w) => plainQuotes(d.meta.title).search(w) >= 0) });
  }
  return hits.sort((a, b) => Number(b.named) - Number(a.named)).map(({ named: _, ...hit }) => hit);
}

function passes(d: SearchDoc, f: Partial<Record<FilterKey, string[]>>) {
  const any = (vals: string[] | undefined, test: (v: string) => boolean) => !vals || vals.some(test);
  const tags = (Array.isArray(d.meta.tags) ? d.meta.tags : []).map(lc);
  return (
    any(f.type, (v) => lc(d.meta.type) === v) &&
    any(f.status, (v) => lc(d.meta.status) === v) &&
    any(f.label, (v) => lc(d.meta.label) === v) &&
    any(f.tag, (v) => tags.includes(v)) &&
    any(f.in, (v) => d.path.toLowerCase().startsWith(v.replace(/\/$/, '') + '/'))
  );
}

function snippet(body: string, terms: string[]): string {
  const text = plainSearchText(body);
  if (!text) return '';
  const lower = text.toLowerCase();
  let at = -1;
  for (const t of terms) {
    at = lower.indexOf(t.toLowerCase());
    if (at >= 0) break;
  }
  if (at < 0) return text.slice(0, 140) + (text.length > 140 ? '…' : '');
  const start = Math.max(0, at - 50);
  return (start ? '…' : '') + text.slice(start, start + 150) + (start + 150 < text.length ? '…' : '');
}

export class ProjectSearch {
  private docs = new Map<string, SearchDoc>();
  private mini = new MiniSearch<{ id: string; title: string; synopsis: string; body: string; tags: string; notes: string }>({
    fields: ['title', 'synopsis', 'body', 'tags', 'notes'],
    storeFields: [],
    searchOptions: { boost: { title: 4, synopsis: 2, tags: 2 }, prefix: true, fuzzy: 0.15, combineWith: 'AND' },
  });

  constructor(docs: SearchDoc[]) {
    for (const d of docs) this.docs.set(d.path, d);
    this.mini.addAll(
      docs.map((d) => ({
        id: d.path,
        title: d.meta.title,
        synopsis: String(d.meta.synopsis ?? ''),
        body: plainSearchText(d.body, { keepCommands: true }),
        tags: (Array.isArray(d.meta.tags) ? d.meta.tags : []).join(' '),
        notes: String(d.meta.notes ?? ''),
      })),
    );
  }

  search(q: string, limit = 200): SearchHit[] {
    const { text, filters } = parseQuery(q);
    const hit = (d: SearchDoc, score: number, terms: string[]): SearchHit => ({
      path: d.path,
      title: d.meta.title,
      type: d.meta.type,
      status: d.meta.status as string | undefined,
      snippet: String(d.meta.synopsis ?? '') && !terms.length ? plainSearchText(String(d.meta.synopsis)) : snippet(d.body, terms),
      score,
    });
    if (!text) {
      if (!Object.keys(filters).length) return [];
      return [...this.docs.values()]
        .filter((d) => passes(d, filters))
        .sort((a, b) => a.meta.title.localeCompare(b.meta.title))
        .slice(0, limit)
        .map((d) => hit(d, 0, []));
    }
    return this.mini
      .search(text)
      .map((r) => ({ r, d: this.docs.get(r.id as string)! }))
      .filter(({ d }) => d && passes(d, filters))
      .slice(0, limit)
      .map(({ r, d }) => hit(d, r.score, r.terms));
  }
}
