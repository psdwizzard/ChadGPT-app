// Adventure books: the reader chooses what happens next. A page keeps its choices in its own front
// matter and points at other pages by id, so renaming or moving a page never breaks a path.
import type { Doc, DocMeta, ProjectSettings } from './types';

export type Choice = { text: string; /** Page id. Missing until the page exists. */ to?: string };
export type AdventurePage = {
  id: string; path: string; title: string; ending: boolean;
  /** `to` is only set when that page exists. */
  choices: Choice[];
  /** Fewest choices from the first page, or undefined when no path leads here. */
  steps?: number;
};
export type Problem = { path: string; title: string; text: string };

export const isFrontMatter = (title: string) => /^(title page|front matter)$/i.test(title);
export const inBook = (doc: { path: string; meta: DocMeta }) =>
  doc.path.startsWith('Manuscript/') && !['dialogue', 'strings'].includes(doc.meta.type);

export function pageChoices(meta: DocMeta): Choice[] {
  if (!Array.isArray(meta.choices)) return [];
  return meta.choices.flatMap((c) => c && typeof c === 'object'
    ? [{ text: String(c.text ?? ''), to: typeof c.to === 'string' && c.to ? c.to : undefined }] : []);
}

/** The writer's setting decides. Without one, a book with choices in it is an adventure. */
export const isAdventure = (settings: Pick<ProjectSettings, 'adventure'>, docs: { meta: DocMeta }[]) =>
  settings.adventure ?? docs.some((d) => pageChoices(d.meta).length > 0);

/** Every page and path. `docs` must be in book order: the first page is where the reader starts. */
export function adventureMap(docs: Doc[]) {
  const book = docs.filter((d) => inBook(d) && !isFrontMatter(d.meta.title));
  const ids = new Set(book.map((d) => d.meta.id));
  const pages: AdventurePage[] = book.map((d) => ({
    id: d.meta.id, path: d.path, title: d.meta.title, ending: d.meta.ending === true,
    choices: pageChoices(d.meta).map(({ text, to }) => ({ text, to: to && ids.has(to) ? to : undefined })),
  }));
  const byId = new Map(pages.map((p) => [p.id, p]));
  const queue = pages.slice(0, 1);
  if (queue.length) queue[0].steps = 0;
  for (const page of queue) for (const { to } of page.choices) {
    const next = to && byId.get(to);
    if (!next || next.steps !== undefined) continue;
    next.steps = page.steps! + 1;
    queue.push(next);
  }
  const problems: Problem[] = [];
  pages.forEach(({ path, title, choices, ending, steps }, i) => {
    const add = (text: string) => problems.push({ path, title, text });
    if (!book[i].body.trim()) add('Nothing is written here yet.');
    for (const c of choices) if (!c.to) add(`“${c.text || 'A choice'}” doesn’t lead anywhere yet.`);
    if (!choices.length && !ending) add('The path stops here. Add a choice or mark it as an ending.');
    if (steps === undefined) add('No path leads here.');
  });
  return { pages, problems, endings: pages.filter((p) => p.ending).length };
}

export type Point = { x: number; y: number };
/** Room for one page on the map. */
export const PAGE_GAP = { x: 210, y: 170 };

/**
 * Where each page goes on the map. Rows are choices from the start, and pages no path leads to sit in
 * a last row of their own. Once the writer has placed pages by hand those stay put, and a new page
 * goes under the one that leads to it.
 */
export function placePages(pages: AdventurePage[], pins: Record<string, Point> = {}): Map<string, Point> {
  const deepest = Math.max(0, ...pages.map((p) => p.steps ?? 0));
  const row = (page: AdventurePage) => page.steps ?? deepest + 1;
  const at = new Map(pages.flatMap((p) => pins[p.id] ? [[p.id, pins[p.id]] as const] : []));
  const leadHere = (page: AdventurePage) => pages.filter((p) => at.has(p.id) && p.choices.some((c) => c.to === page.id));
  if (at.size) {
    for (const page of pages.filter((p) => !at.has(p.id)).sort((a, b) => row(a) - row(b))) {
      const [parent] = leadHere(page);
      const above = parent ? at.get(parent.id)! : { x: 0, y: Math.max(...[...at.values()].map((p) => p.y)) };
      const spot = { x: above.x, y: above.y + PAGE_GAP.y };
      while ([...at.values()].some((p) => Math.abs(p.x - spot.x) < PAGE_GAP.x && Math.abs(p.y - spot.y) < 80)) spot.x += PAGE_GAP.x;
      at.set(page.id, spot);
    }
    return at;
  }
  for (let y = 0; y <= deepest + 1; y++) {
    // Under the pages that lead here, so lines cross less.
    const order = pages.filter((p) => row(p) === y).map((page) => {
      const parents = leadHere(page);
      return { page, pull: parents.reduce((sum, p) => sum + at.get(p.id)!.x, 0) / (parents.length || 1) };
    }).sort((a, b) => a.pull - b.pull);
    order.forEach(({ page }, i) => at.set(page.id, { x: (i - (order.length - 1) / 2) * PAGE_GAP.x, y: y * PAGE_GAP.y }));
  }
  return at;
}

/** Where a page sits in the playable web page. */
export const playAnchor = (id: string) => `p-${id.replace(/[^\w-]/g, '')}`;

function hash(text: string) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/**
 * The book for paper: numbered passages and "turn to 12". They are mixed up so the next one down the
 * page is not a spoiler, and always the same way, so a reprint keeps its numbers.
 */
export function numberedPages(docs: Doc[]): { front: Doc[]; pages: { number: number; doc: Doc; choices: { text: string; number?: number }[] }[] } {
  const book = docs.filter(inBook);
  const [first, ...rest] = book.filter((d) => !isFrontMatter(d.meta.title));
  const order = first ? [first, ...rest.sort((a, b) => hash(a.meta.id) - hash(b.meta.id))] : [];
  const numbers = new Map(order.map((d, i) => [d.meta.id, i + 1]));
  return {
    front: book.filter((d) => isFrontMatter(d.meta.title)),
    pages: order.map((doc, i) => ({ number: i + 1, doc, choices: pageChoices(doc.meta).map(({ text, to }) => ({ text, number: to && numbers.get(to) || undefined })) })),
  };
}
