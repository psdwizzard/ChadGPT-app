import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { adventureMap, isAdventure, numberedPages, pageChoices, placePages } from '../core/adventure';
import { buildAdventure, buildHtml, collect, printedAdventure } from '../core/compile';
import { buildDocx } from '../core/docx';
import { createDoc, createProject, readDoc, renameNode, saveDoc, trashNode } from '../core/project';
import type { Doc } from '../core/types';

let root: string;
beforeEach(async () => {
  root = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'adventure-')), 'story');
  await createProject(root, 'The Cave');
  await trashNode(root, 'Manuscript/start-here.md');
});
afterEach(() => fs.rm(path.dirname(root), { recursive: true, force: true }));

const page = (title: string, body: string) => createDoc(root, 'Manuscript', 'scene', title).then((d) => ({ ...d, body }));
const link = (doc: Doc, ...to: [string, Doc?][]) => saveDoc(root, { ...doc, meta: { ...doc.meta, choices: to.map(([text, d]) => ({ text, to: d?.meta.id })) } });
const docs = async () => (await collect(root, ['Manuscript'])).flatMap((i) => i.kind === 'doc' ? [i.doc] : []);

async function cave() {
  const mouth = await page('Cave mouth', 'You stand at the cave.\n\n![Cave](../assets/cave.png)');
  const dark = await page('The dark', 'It is dark. [[Cave mouth|The way back]] is behind you.');
  const eaten = await page('Secretly eaten', 'A bear eats you.');
  await fs.writeFile(path.join(root, 'assets/cave.png'), 'pixels');
  await link(mouth, ['Go in', dark], ['Go home: now *quickly* <b>.', eaten]);
  await link(dark, ['Turn back', mouth], ['Shout', eaten], ['Light a match']);
  await saveDoc(root, { ...eaten, meta: { ...eaten.meta, ending: true } });
  return { mouth, dark, eaten };
}

it('maps loops, endings, loose ends and pages nothing leads to', async () => {
  const { mouth, eaten } = await cave();
  await page('Attic', '').then((d) => saveDoc(root, d));
  const map = adventureMap(await docs());
  expect(map.pages.map((p) => [p.title, p.steps])).toEqual([['Cave mouth', 0], ['The dark', 1], ['Secretly eaten', 1], ['Attic', undefined]]);
  expect(map.endings).toBe(1);
  expect(map.problems.map((p) => `${p.title}: ${p.text}`)).toEqual([
    'The dark: “Light a match” doesn’t lead anywhere yet.', 'Attic: Nothing is written here yet.',
    'Attic: The path stops here. Add a choice or mark it as an ending.', 'Attic: No path leads here.',
  ]);
  // Paths survive a rename. A page that is gone leaves a loose end, not a broken link.
  await renameNode(root, eaten.path, 'Bear');
  expect(adventureMap(await docs()).pages[0].choices[1].to).toBe(eaten.meta.id);
  await trashNode(root, 'Manuscript/bear.md');
  expect(adventureMap(await docs()).problems.filter((p) => p.path === mouth.path)).toHaveLength(1);
});

it('leaves pages where the writer put them, and finds a free spot for new ones', async () => {
  const { mouth, dark, eaten } = await cave();
  const { pages } = adventureMap(await docs());
  const pins = { [mouth.meta.id]: { x: 500, y: 40 }, [dark.meta.id]: { x: 500, y: 210 } };
  const at = placePages(pages, pins);
  expect(at.get(mouth.meta.id)).toEqual({ x: 500, y: 40 });
  expect(at.get(dark.meta.id)).toEqual({ x: 500, y: 210 });
  // The spot under Cave mouth is taken, so it goes beside it rather than on top.
  expect(at.get(eaten.meta.id)).toEqual({ x: 710, y: 210 });
  expect(placePages(pages, { gone: { x: 1, y: 1 } })).toEqual(placePages(pages));
});

it('treats a book as an adventure when the writer says so, or else when it has choices', async () => {
  const { mouth } = await cave();
  const all = await docs();
  expect(isAdventure({}, all)).toBe(true);
  expect(isAdventure({ adventure: false }, all)).toBe(false);
  expect(isAdventure({}, [mouth])).toBe(false);
  expect(isAdventure({ adventure: true }, [mouth])).toBe(true);
  expect(pageChoices({ ...mouth.meta, choices: ['junk', null, { text: 'Go', to: 7 }] })).toEqual([{ text: 'Go', to: undefined }]);
});

it('makes a playable page that needs nothing else, and never shows the private titles', async () => {
  const { mouth, dark, eaten } = await cave();
  const html = await buildAdventure(root, await collect(root, ['Manuscript']), 'The Cave');
  expect(html).toContain(`<a href="#p-${dark.meta.id}">Go in</a>`);
  expect(html).toContain('Go home: now *quickly* &lt;b&gt;.');
  expect(html).toContain('Light a match (not written yet)');
  expect(html).toContain('data:image/png;base64');
  expect(html).toContain('The way back is behind you');
  expect(html).not.toMatch(/Secretly eaten|<script|\[\[/);
  // CSS hides the first page once another is open, which only works while it comes last.
  expect(html.lastIndexOf('<section')).toBe(html.indexOf(`<section id="p-${mouth.meta.id}"`));
  expect(html).toMatch(new RegExp(`id="p-${eaten.meta.id}"[\\s\\S]*The End[\\s\\S]*Start over`));
});

it('prints numbered pages whose directions match, in the same order every time', async () => {
  const { mouth, dark, eaten } = await cave();
  const { pages } = numberedPages(await docs());
  const number = (d: Doc) => pages.find((p) => p.doc.meta.id === d.meta.id)!.number;
  expect(number(mouth)).toBe(1);
  expect(numberedPages((await docs()).reverse().sort((a) => a.meta.id === mouth.meta.id ? -1 : 0)).pages.map((p) => p.doc.meta.id)).toEqual(pages.map((p) => p.doc.meta.id));
  const items = printedAdventure(await collect(root, ['Manuscript']));
  const text = (d: Doc) => { const it = items.find((i) => i.kind === 'doc' && i.doc.meta.id === d.meta.id)!; return it.kind === 'doc' ? it.doc : undefined!; };
  expect(text(mouth).body).toContain(`Go in: **turn to ${number(dark)}**`);
  expect(text(dark).body).toContain('Turn back: **turn to 1**');
  expect(text(dark).body).toContain('Light a match: **not written yet**');
  expect(text(eaten).body).toMatch(/\*\*The End\*\*$/);
  expect(items.map((i) => i.kind === 'doc' && i.doc.meta.title)).toEqual(['1', '2', '3']);
  const options = { format: 'pdf', folders: ['Manuscript'], titlePage: true, synopsis: false, pageBreaks: true } as const;
  const html = await buildHtml(root, items, { ...options, folders: ['Manuscript'] }, 'The Cave');
  expect(html).toContain('Go home: now *quickly* &lt;b&gt;: <strong>turn to');
  expect((await buildDocx(root, items, { ...options, folders: ['Manuscript'] }, 'The Cave')).length).toBeGreaterThan(1000);
  expect((await readDoc(root, mouth.path)).body).not.toContain('turn to');
});
