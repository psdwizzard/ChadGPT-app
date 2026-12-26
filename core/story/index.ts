import fs from 'node:fs/promises';
import path from 'node:path';
import { parseDoc } from '../doc';
import { LinkIndex } from '../links';
import { FOLDER_META } from '../project';
import type { Doc } from '../types';

const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu));
const chapter = (d: Doc) => d.meta.type === 'scene' || d.path.startsWith('Manuscript/');
const ref = (d: Doc) => ({ path: d.path, title: d.meta.title, type: d.meta.type });
const collate = new Intl.Collator(undefined, { numeric: true });
const short = (text: string, n: number) => text.length > n ? text.slice(0, n - 1) + '…' : text;

type Chunk = { doc: Doc; offset: number; text: string; terms: Set<string> };
type Entry = { stamp: string; doc: Doc; chunks: Chunk[]; targets: Set<string>; summary: string };

/** Heading offsets into the exact Markdown, never the editor's rendered text. */
export function section(body: string, name: string) {
  let start = -1, end = body.length, level = 0;
  for (const m of body.matchAll(/^(#{1,6})[ \t]+(.+)$/gm)) {
    if (start >= 0 && m[1].length <= level && end === body.length) end = m.index;
    if (m[2].trim().toLowerCase() !== name.trim().toLowerCase()) continue;
    if (start >= 0) throw new Error('That heading appears twice. Read by offset instead.');
    start = m.index;
    level = m[1].length;
  }
  return start < 0 ? undefined : { start, end };
}

function summary(doc: Doc) {
  const first = doc.body.slice(0, 1000).replace(/^#+ .*$/gm, '').replace(/\s+/g, ' ').trim();
  return short(String(doc.meta.synopsis || doc.meta.role || first).replace(/\s+/g, ' '), 180);
}

/** File stamps, not a watcher: a sync, editor save or move is visible on the next lookup. */
export class StoryIndex {
  private files = new Map<string, Entry>();
  private postings = new Map<string, Set<Chunk>>();
  private ordered: Entry[] = [];
  private scanning?: Promise<void>;

  constructor(readonly root: string) {}

  async refresh() {
    this.scanning ??= this.scan().finally(() => { this.scanning = undefined; });
    await this.scanning;
    return this;
  }

  private drop(rel: string, entry: Entry) {
    for (const chunk of entry.chunks) for (const word of chunk.terms) {
      const hits = this.postings.get(word)!;
      hits.delete(chunk);
      if (!hits.size) this.postings.delete(word);
    }
    this.files.delete(rel);
  }

  private async load(rel: string) {
    const file = path.join(this.root, rel);
    const stat = await fs.lstat(file, { bigint: true });
    if (!stat.isFile()) throw new Error('Only regular story documents can be read.');
    const stamp = `${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
    const old = this.files.get(rel);
    if (old?.stamp === stamp) return old;
    const doc = { path: rel, ...parseDoc(await fs.readFile(file, 'utf8'), path.basename(rel, '.md')) };
    if (old) this.drop(rel, old);
    const chunks: Chunk[] = [];
    const add = (text: string, offset: number) => {
      const chunk = { doc, offset, text, terms: words(text) };
      chunks.push(chunk);
      for (const word of chunk.terms) {
        let hits = this.postings.get(word);
        if (!hits) this.postings.set(word, hits = new Set());
        hits.add(chunk);
      }
    };
    const targets = new Set<string>();
    if (path.basename(rel) !== FOLDER_META) {
      for (const link of new LinkIndex([doc]).links) targets.add(link.target.toLowerCase());
      add(Object.values(doc.meta).join(' '), -1);
      // Small overlapping windows rank nearby clues above coincidences across a long chapter.
      for (let at = 0; at < doc.body.length; at += 1600) add(doc.body.slice(at, at + 2000), at);
    }
    const entry = { stamp, doc, chunks, targets, summary: summary(doc) };
    this.files.set(rel, entry);
    return entry;
  }

  private async scan() {
    const seen = new Set<string>();
    const visit = async (folder: string): Promise<Entry[]> => {
      const entries = await fs.readdir(path.join(this.root, folder), { withFileTypes: true });
      const children: string[] = [];
      const dirs = new Set<string>();
      let order: unknown;
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'assets' || e.name === 'node_modules') continue;
        if (e.isDirectory()) dirs.add(e.name);
        else if (!e.isFile() || !e.name.endsWith('.md') || (!folder && e.name === 'README.md')) continue;
        if (e.name === FOLDER_META) {
          const rel = folder + e.name;
          seen.add(rel);
          order = (await this.load(rel)).doc.meta.order;
        } else children.push(e.name);
      }
      const rank = new Map((Array.isArray(order) ? order : []).map((name, i) => [name, i]));
      children.sort((a, b) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity) || collate.compare(a, b));
      const result: Entry[] = [];
      for (let i = 0; i < children.length; i += 32) {
        const batch = await Promise.all(children.slice(i, i + 32).map(async name => {
          const rel = folder + name;
          if (dirs.has(name)) return visit(rel + '/');
          seen.add(rel);
          return this.load(rel);
        }));
        for (const item of batch) Array.isArray(item) ? result.push(...item) : result.push(item);
      }
      return result;
    };
    this.ordered = await visit('');
    for (const [rel, entry] of this.files) if (!seen.has(rel)) this.drop(rel, entry);
  }

  get(rel: string) {
    const entry = this.files.get(rel);
    if (!entry?.chunks.length) throw new Error('Document not found. Check the outline for its current path.');
    return entry.doc;
  }

  /** Every document in book order. */
  all() {
    return this.ordered.map(e => e.doc);
  }

  outline(folder = '', offset = 0, limit = 40) {
    const rows = folder ? this.ordered.filter(e => e.doc.path.startsWith(folder.replace(/\/$/, '') + '/')) : this.ordered;
    return { total: rows.length, documents: rows.slice(offset, offset + limit).map(e => ({ ...ref(e.doc), summary: e.summary })) };
  }

  search(query: string, folder = '', limit = 8, offset = 0) {
    const phrase = query.trim().toLowerCase();
    const terms = [...words(phrase)].sort((a, b) => (this.postings.get(a)?.size ?? 0) - (this.postings.get(b)?.size ?? 0));
    const matches: { chunk: Chunk; at: number; exact: boolean }[] = [];
    for (const chunk of this.postings.get(terms[0]) ?? []) {
      if (!chunk.doc.path.startsWith(folder) || !terms.every(t => chunk.terms.has(t))) continue;
      const text = chunk.text.toLowerCase();
      const at = text.indexOf(phrase);
      matches.push({ chunk, at: at >= 0 ? at : text.indexOf(terms[0]), exact: at >= 0 });
    }
    matches.sort((a, b) => Number(b.exact) - Number(a.exact));
    // Nobody remembers the exact words of chapter 1. If no passage has them all, rank by the rarest it does have.
    const partial = !matches.length && terms.length > 1;
    if (partial) {
      const total = this.ordered.reduce((n, e) => n + e.chunks.length, 0);
      const scores = new Map<Chunk, number>();
      for (const term of terms) {
        const hits = this.postings.get(term);
        if (!hits) continue;
        const weight = Math.log(1 + total / hits.size);
        for (const chunk of hits) if (chunk.doc.path.startsWith(folder)) scores.set(chunk, (scores.get(chunk) ?? 0) + weight);
      }
      for (const [chunk] of [...scores].sort((a, b) => b[1] - a[1])) {
        const rarest = terms.find(t => chunk.terms.has(t))!;
        matches.push({ chunk, at: Math.max(0, chunk.text.toLowerCase().indexOf(rarest)), exact: false });
      }
    }
    const results = [];
    const previous = new Map<string, number>();
    for (const { chunk, at } of matches) {
      const { doc, text } = chunk;
      const position = chunk.offset < 0 ? -1 : chunk.offset + at;
      if (previous.get(doc.path) === position) continue;
      previous.set(doc.path, position);
      if (offset-- > 0) continue;
      results.push({ ...ref(doc), offset: position < 0 ? 'metadata' : position, snippet: text.slice(Math.max(0, at - 120), at + 240),
        ...(partial && { partial }) });
      if (results.length === limit) break;
    }
    return results;
  }

  lookup(name: string, offset = 0) {
    const key = name.trim().toLowerCase();
    const matches = this.ordered.filter(({ doc }) => ['character', 'location'].includes(doc.meta.type) &&
      [doc.path, doc.meta.title, doc.meta.id, String(doc.meta.speaker_id ?? '')].some(n => n.toLowerCase() === key));
    if (!matches.length) throw new Error('No matching person or place. Search for alternate spellings.');
    if (matches.length > 1) return { chooseByPath: matches.map(m => m.doc.path) };
    const { doc } = matches[0];
    const keys = [doc.meta.title, doc.meta.id, String(doc.meta.speaker_id ?? '')].filter(Boolean).map(s => s.toLowerCase());
    const backlinks = this.ordered.filter(e => keys.some(k => e.targets.has(k))).map(e => e.doc.path);
    const scenes = new Set(backlinks.filter(p => chapter(this.get(p))));
    for (const n of keys) {
      const first = [...words(n)][0];
      const exact = new RegExp(`(?<![\\p{L}\\p{N}])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu');
      for (const c of this.postings.get(first) ?? []) {
        if (c.offset >= 0 && chapter(c.doc) && !scenes.has(c.doc.path) && exact.test(c.text)) scenes.add(c.doc.path);
      }
    }
    const facts = section(doc.body, 'Story facts');
    return { ...ref(doc), meta: doc.meta, sheet: short(doc.body, 3500),
      facts: facts ? short(doc.body.slice(facts.start, facts.end), 3000) : '',
      backlinks: backlinks.slice(offset, offset + 40), scenes: [...scenes].slice(offset, offset + 40),
      totalBacklinks: backlinks.length, totalScenes: scenes.size };
  }

  brief() {
    // A byte is a conservative upper bound for one byte-pair token, even for non-Latin prose.
    const group = (heading: string, include: (d: Doc) => boolean, bytes: number, opening = bytes) => {
      const lines = this.ordered.filter(e => include(e.doc)).map(e => `${short(e.doc.meta.title, 72)}: ${short(e.summary, 100)}\n`);
      const take = (from: string[], budget: number) => {
        let n = 0;
        while (n < from.length && (budget -= Buffer.byteLength(from[n])) >= 0) n++;
        return n;
      };
      if (take(lines, bytes) === lines.length) return `${heading}:\n${lines.join('')}`;
      const head = take(lines, opening);
      const tail = take(lines.slice(head).reverse(), bytes - opening);
      return `${heading}:\n${lines.slice(0, head).join('')}… ${lines.length - head - tail} more in story_outline …\n${tail ? lines.slice(-tail).join('') : ''}`;
    };
    // In a long book the newest chapters matter most, so the middle is what gets left out.
    return group('Cast', d => d.meta.type === 'character', 5000) + group('Places', d => d.meta.type === 'location', 2500) +
      group('Chapters (synopsis or opening)', chapter, 8000, 2000);
  }
}
