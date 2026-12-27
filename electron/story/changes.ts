import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { diffChars } from 'diff';
import { pageChoices, inBook, type Choice } from '../../core/adventure';
import { newId, parseDoc, serializeDoc, slugify } from '../../core/doc';
import { docType, pictureField } from '../../core/doctypes';
import { parseRelationship } from '../../core/links';
import { linkFromDoc } from '../../core/images';
import { atomicWrite, createDoc, FOLDER_META, IMAGE_EXT, saveDoc, trashNode } from '../../core/project';
import { section } from '../../core/story';
import type { StoryChange, ToolCallContext } from '../../core/contract';
import type { DocMeta } from '../../core/types';
import { optional, projectPath, StoryStore } from './storage';

type Certainty = StoryChange['certainty'];
type Edit = { path: string; summary: string } & (
  | { kind: 'write'; text: string; mode: 'append' | 'replace'; expected?: string }
  | { kind: 'replace'; oldText: string; newText: string }
  | { kind: 'fact'; fact: string; asOf?: string; certainty: Certainty }
  | { kind: 'facts'; facts: { fact: string; asOf?: string }[] }
);
type Fact = { text: string; asOf?: string; bullet: string; header: boolean };
type Patch = { at: number; before: string; replacement: string; fact?: Fact };
type Paths = { choices: Choice[]; ending: boolean };
/** Names by field: love_interests, allies, relationships. */
export type Links = Record<string, string[]>;
type Undo = { kind: 'file'; hash: string } | { kind: 'paths'; docId: string; before: Paths; after: Paths } |
  { kind: 'picture'; docId: string; field: string; before?: string; after: string } |
  { kind: 'links'; docId: string; added: Links } | {
  kind: 'text'; docId?: string; body: string; at: number; length: number; before: string; fact?: Fact;
};
const edited = 'That part has changed since Chad wrote it. Nothing was changed.';
const heading = '## Story facts';

async function undoPath(root: string, id: string) {
  if (!/^[a-z0-9_-]+$/i.test(id)) throw new Error('Invalid change.');
  return projectPath(root, `.gitscribe/cache/undo/${id}.json`);
}

async function remember(root: string, change: StoryChange, undo: Undo) {
  const file = await undoPath(root, change.id);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await atomicWrite(file, JSON.stringify(undo));
}

async function digest(file: string) {
  const hash = createHash('sha256');
  const handle = await fs.open(file);
  for await (const chunk of handle.createReadStream()) hash.update(chunk);
  return hash.digest('hex');
}

/** A new page that has since been connected to others, or given a picture, is still the page Chad wrote. */
async function untouched(file: string, hash: string) {
  if (await digest(file) === hash) return true;
  if (!file.endsWith('.md')) return false;
  const { meta, body } = parseDoc(await fs.readFile(file, 'utf8'));
  return createHash('sha256').update(serializeDoc({ ...meta, choices: undefined, ending: undefined, portrait: undefined, image: undefined }, body)).digest('hex') === hash;
}

export async function rememberAsset(store: StoryStore, change: StoryChange) {
  if (!change.path.startsWith('assets/') && !change.path.startsWith('.gitscribe/cache/media/')) throw new Error('Invalid media path.');
  const file = await projectPath(store.root, change.path);
  await remember(store.root, change, { kind: 'file', hash: await digest(file) });
}

async function provenance(root: string, change: StoryChange, fact: Fact,
  chatId: string, messageId: string) {
  const file = await projectPath(root, '.gitscribe/facts.jsonl');
  await fs.appendFile(file, JSON.stringify({ id: newId(), changeId: change.id, chatId, messageId, path: change.path,
    fact: fact.text, asOf: fact.asOf, header: fact.header, certainty: change.certainty, undone: change.undone, createdAt: Date.now() }) + '\n');
}

export async function create(store: StoryStore, call: ToolCallContext,
  input: { title: string; type: string; folder?: string; text?: string; synopsis?: string; fields?: Record<string, unknown> }) {
  const folder = input.folder ?? docType(input.type).folder;
  if (folder.split('/').some(s => s.startsWith('.') || /^(assets|node_modules)$/i.test(s))) throw new Error('Choose a story folder.');
  return store.ctx.writeStory(async root => {
    if (root !== store.root) throw new Error('The story has changed.');
    call.signal.throwIfAborted();
    const dir = await projectPath(root, folder);
    await projectPath(root, `${folder}/${FOLDER_META}`);
    await projectPath(root, `${folder}/${slugify(input.title)}.md`);
    const entries = await optional(fs.readdir(dir, { withFileTypes: true }));
    if (entries?.some(e => e.isSymbolicLink())) throw new Error('Choose a story folder without shortcut files.');
    const doc = await createDoc(root, folder, input.type, input.title, { ...input.fields, synopsis: input.synopsis });
    const change: StoryChange = { id: newId(), kind: 'created', path: doc.path, title: doc.meta.title, docType: doc.meta.type,
      summary: `Created ${doc.meta.title}`, certainty: 'canon' };
    try {
      if (input.text !== undefined) await saveDoc(root, { ...doc, body: input.text });
      await remember(root, change, { kind: 'file', hash: await digest(path.join(root, doc.path)) });
    } catch (err) {
      await trashNode(root, doc.path);
      throw err;
    }
    call.addChange(change);
    return { paths: [doc.path], change, value: change };
  });
}

function factBullet(certainty: Certainty, fact: string, asOf?: string) {
  return `- (${certainty}${asOf ? `, as of ${asOf}` : ''}) ${fact}`;
}

// The local undo cache is intentionally not synced. A filed fact is also identified by
// its provenance and exact bullet, so the writer can act on it on a different machine.
async function syncedFact(root: string, change: StoryChange, chatId: string, messageId: string, file: string): Promise<Undo> {
  const log = await fs.readFile(await projectPath(root, '.gitscribe/facts.jsonl'), 'utf8');
  const lines = log.trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const entry = JSON.parse(lines[i]);
    if (entry.changeId !== change.id || entry.chatId !== chatId || entry.messageId !== messageId) continue;
    if (entry.undone || entry.path !== change.path || /[\r\n]/.test(entry.fact + entry.asOf)) throw new Error(edited);
    const { body } = parseDoc(await fs.readFile(file, 'utf8'));
    const bullet = factBullet(change.certainty, entry.fact, entry.asOf);
    const start = body.indexOf(bullet);
    if (start < 0 || start !== body.lastIndexOf(bullet)) throw new Error(edited);
    let at = start;
    if (body[at - 1] === '\n') at--;
    const prefix = body.slice(0, start);
    if (entry.header && prefix.endsWith(heading + '\n\n')) {
      at = prefix.length - heading.length - 2;
      if (body.slice(0, at).endsWith('\n\n')) at -= 2;
    }
    return { kind: 'text', at, body, before: '', length: start + bullet.length - at,
      fact: { bullet, text: entry.fact, asOf: entry.asOf, header: entry.header } };
  }
  throw new Error(edited);
}

function factPatch(body: string, input: Extract<Edit, { kind: 'fact' }>) {
  const facts = section(body, 'Story facts');
  const end = facts?.end ?? body.length;
  const at = body.slice(0, end).trimEnd().length;
  const bullet = factBullet(input.certainty, input.fact, input.asOf);
  if (facts && body.slice(facts.start, end).split(/\r?\n/).includes(bullet)) throw new Error('That fact is already on this sheet.');
  const prefix = facts ? '\n' : (at ? '\n\n' : '') + heading + '\n\n';
  return { at, before: '', replacement: prefix + bullet,
    fact: { text: input.fact, asOf: input.asOf, bullet, header: !facts } };
}

/** Several facts read from the writer's own manuscript, added and undone as one change. */
function factsPatch(body: string, input: Extract<Edit, { kind: 'facts' }>): Patch {
  const facts = section(body, 'Story facts');
  const end = facts?.end ?? body.length;
  const at = body.slice(0, end).trimEnd().length;
  const have = new Set(facts ? body.slice(facts.start, end).split(/\r?\n/) : []);
  const bullets = input.facts.map(f => factBullet('canon', f.fact, f.asOf)).filter(b => !have.has(b));
  if (!bullets.length) throw new Error('Those facts are already on this sheet.');
  return { at, before: '', replacement: (facts ? '\n' : (at ? '\n\n' : '') + heading + '\n\n') + bullets.join('\n') };
}

function prosePatch(body: string, input: Exclude<Edit, { kind: 'fact' | 'facts' }>) {
  if (input.kind === 'replace') {
    const at = body.indexOf(input.oldText);
    if (at === -1) throw new Error('Passage not found. Read the current Markdown and copy the exact text.');
    if (body.indexOf(input.oldText, at + 1) !== -1) throw new Error('That passage appears more than once. Include more surrounding text.');
    return { at, before: input.oldText, replacement: input.newText };
  }
  const content = body.trimEnd();
  if (input.mode === 'replace') {
    if (content && content !== input.expected?.trimEnd()) throw new Error('The current text does not match. Read it first or replace one exact passage.');
    return { at: 0, before: content, replacement: input.text };
  }
  return { at: content.length, before: '', replacement: (content ? '\n\n' : '') + input.text };
}

export async function edit(store: StoryStore, call: ToolCallContext, input: Edit) {
  return store.ctx.writeStory(async root => {
    if (root !== store.root) throw new Error('The story has changed.');
    call.signal.throwIfAborted();
    // Resolve against the binder after the editor flush; never write a tool-supplied file directly.
    const doc = (await store.index.refresh()).get(input.path);
    const file = await projectPath(root, doc.path);
    const raw = await fs.readFile(file, 'utf8');
    const { meta, body } = parseDoc(raw, doc.meta.title);
    if (meta.status === 'Locked') throw new Error('This document is locked. Unlock it before editing.');
    const change: StoryChange = { id: newId(), kind: input.kind === 'fact' || input.kind === 'facts' ? 'filed' : 'edited', path: doc.path,
      title: meta.title, docType: meta.type, summary: input.summary, certainty: input.kind === 'fact' ? input.certainty : 'canon' };
    const patch: Patch = input.kind === 'fact' ? factPatch(body, input) : input.kind === 'facts' ? factsPatch(body, input) : prosePatch(body, input);
    const { at, before, replacement, fact } = patch;
    if (replacement === before) throw new Error('That text is already in place.');
    const after = body.slice(0, at) + replacement + body.slice(at + before.length);
    const docId = raw.slice(0, raw.length - body.length).includes(meta.id) ? meta.id : undefined;
    await remember(root, change, { kind: 'text', docId, body: after, at, length: replacement.length, before, fact });
    await atomicWrite(file, raw.slice(0, raw.length - body.length) + after);
    if (fact) {
      try { await provenance(root, change, fact, call.chatId, call.messageId); }
      catch (error) { await atomicWrite(file, raw); throw error; }
    }
    call.addChange(change);
    return { paths: [doc.path], change, value: change };
  });
}

const pathsOf = (meta: DocMeta): Paths => ({ choices: pageChoices(meta), ending: meta.ending === true });
const samePaths = (a: Paths, b: Paths) => JSON.stringify(a) === JSON.stringify(b);

/** Connect pages of an adventure book. Each page gets its own card, because the writer may want to undo just one. */
export async function connect(store: StoryStore, call: ToolCallContext,
  pages: { path: string; choices: { text: string; to?: string }[]; ending?: boolean }[]) {
  const results = [];
  for (const page of pages) {
    results.push(await store.ctx.writeStory(async root => {
      if (root !== store.root) throw new Error('The story has changed.');
      call.signal.throwIfAborted();
      const index = await store.index.refresh();
      const find = (rel: string) => {
        const doc = index.get(rel);
        if (!inBook(doc)) throw new Error(`${rel} is not a page of the book.`);
        return doc;
      };
      const doc = find(page.path);
      const file = await projectPath(root, doc.path);
      const raw = await fs.readFile(file, 'utf8');
      const { meta, body } = parseDoc(raw, doc.meta.title);
      if (meta.status === 'Locked') throw new Error(`${meta.title} is locked. The writer must unlock it first.`);
      const before = pathsOf(meta);
      // Through JSON, as Undo will read it back: a choice without a page has no `to` at all.
      const after: Paths = JSON.parse(JSON.stringify({ choices: page.choices.map(c => ({ text: c.text, to: c.to && find(c.to).meta.id })), ending: page.ending ?? false }));
      if (samePaths(before, after)) return { paths: [], value: { path: doc.path, status: 'already set' } };
      const n = after.choices.length;
      const change: StoryChange = { id: newId(), kind: 'edited', path: doc.path, title: meta.title, docType: meta.type, certainty: 'canon',
        summary: after.ending ? 'Marked as an ending' : n === 1 ? 'Set 1 choice' : `Set ${n} choices` };
      await remember(root, change, { kind: 'paths', docId: meta.id, before, after });
      await atomicWrite(file, serializeDoc({ ...meta, choices: after.choices, ending: after.ending || undefined }, body));
      call.addChange(change);
      return { paths: [doc.path], change, value: { path: doc.path, status: 'saved' } };
    }));
  }
  return results;
}

const listOf = (value: unknown) => Array.isArray(value) ? value.map(String) : [];

/** Add people a character is connected to. Undefined when all of them were there already. */
export async function connectPeople(store: StoryStore, call: ToolCallContext, rel: string, links: Links) {
  return store.ctx.writeStory(async root => {
    if (root !== store.root) throw new Error('The story has changed.');
    call.signal.throwIfAborted();
    const file = await projectPath(root, rel);
    const { meta, body } = parseDoc(await fs.readFile(file, 'utf8'));
    if (meta.status === 'Locked') throw new Error(`${meta.title} is locked. The writer must unlock it first.`);
    const name = (entry: string) => parseRelationship(entry).name.toLowerCase();
    const added: Links = {};
    for (const [field, names] of Object.entries(links)) {
      const known = new Set([meta.title.toLowerCase(), ...listOf(meta[field]).map(name)]);
      const fresh = names.filter(n => !known.has(name(n)) && known.add(name(n)));
      if (fresh.length) added[field] = fresh;
    }
    const people = [...new Set(Object.values(added).flat().map(n => parseRelationship(n).name))];
    if (!people.length) return { paths: [], value: undefined };
    const change: StoryChange = { id: newId(), kind: 'edited', path: rel, title: meta.title, docType: meta.type, summary: `Connected to ${people.join(', ')}`, certainty: 'canon' };
    await remember(root, change, { kind: 'links', docId: meta.id, added });
    const next = Object.fromEntries(Object.entries(added).map(([field, names]) => [field, [...listOf(meta[field]), ...names]]));
    await atomicWrite(file, serializeDoc({ ...meta, ...next }, body));
    call.addChange(change);
    return { paths: [rel], change, value: change };
  });
}

/** Show a picture that is already in the story at the top of a sheet. */
export async function setPicture(store: StoryStore, call: ToolCallContext, input: { path: string; image: string }) {
  return store.ctx.writeStory(async root => {
    if (root !== store.root) throw new Error('The story has changed.');
    call.signal.throwIfAborted();
    const { path: rel, meta: { type } } = (await store.index.refresh()).get(input.path);
    const field = pictureField(type);
    if (!field) throw new Error('Only sheets such as people, places and objects have a picture.');
    if (!input.image.startsWith('assets/') || !IMAGE_EXT.has(path.extname(input.image).toLowerCase())) throw new Error('Choose a picture file in assets.');
    await fs.access(await projectPath(root, input.image)).catch(() => { throw new Error('That picture is not in the story.'); });
    const file = await projectPath(root, rel);
    const { meta, body } = parseDoc(await fs.readFile(file, 'utf8'));
    if (meta.status === 'Locked') throw new Error(`${meta.title} is locked. The writer must unlock it first.`);
    const before = typeof meta[field] === 'string' && meta[field] ? meta[field] : undefined;
    const after = linkFromDoc(rel, input.image);
    if (before === after) return { paths: [], value: { status: 'already set' } };
    const change: StoryChange = { id: newId(), kind: 'edited', path: rel, title: meta.title, docType: meta.type, summary: before ? 'Changed the picture' : 'Added a picture', certainty: 'canon' };
    await remember(root, change, { kind: 'picture', docId: meta.id, field, before, after });
    await atomicWrite(file, serializeDoc({ ...meta, [field]: after }, body));
    call.addChange(change);
    return { paths: [rel], change, value: { status: 'saved' } };
  });
}

/** Map the original interval through unrelated edits. An edit inside it is a conflict,
 * even if an identical phrase remains elsewhere in the document. */
function locate(saved: string, current: string, at: number, length: number) {
  if (current === saved) return at;
  const part = saved.slice(at, at + length);
  if (part && !current.includes(part)) throw new Error(edited);
  // A long addition elsewhere shouldn't require diffing a whole chapter character by character.
  const left = saved.slice(Math.max(0, at - 80), at);
  const right = saved.slice(at + length, at + length + 80);
  const anchor = left + part + right;
  const found = current.indexOf(anchor);
  if (left && right && found >= 0 && found === current.lastIndexOf(anchor) && saved.indexOf(anchor) === saved.lastIndexOf(anchor)) {
    return found + left.length;
  }
  const diff = diffChars(saved, current, { maxEditLength: 4096 });
  if (!diff) throw new Error(edited);
  let pos = 0, shift = 0;
  for (const h of diff) {
    const n = h.value.length;
    if (h.added) {
      if (pos === at && !length || pos > at && pos < at + length) throw new Error(edited);
      if (pos <= at) shift += n;
    } else {
      if (h.removed) {
        if (pos < at + length && pos + n > at) throw new Error(edited);
        if (pos + n <= at) shift -= n;
      }
      pos += n;
    }
  }
  const here = at + shift;
  // A suffix typed onto the very word we wrote counts as editing it, not a new passage.
  if (part && ((/\p{L}$/u.test(part) && /\p{L}/u.test(current[here + length] ?? '') && !/\p{L}/u.test(saved[at + length] ?? '')) ||
    (/^\p{L}/u.test(part) && /\p{L}/u.test(current[here - 1] ?? '') && !/\p{L}/u.test(saved[at - 1] ?? '')))) throw new Error(edited);
  if (current.slice(here, here + length) !== part) throw new Error(edited);
  return here;
}

export async function cardAction(store: StoryStore, chatId: string, messageId: string, id: string, accept: boolean) {
  return store.ctx.writeStory(async root => {
    if (root !== store.root) throw new Error('The story has changed.');
    const log = await store.log(chatId);
    const message = log.messages.find(m => m.id === messageId);
    const old = message?.changes?.find(c => c.id === id);
    if (!message || !old || old.undone) throw new Error('That change is no longer available.');
    if (accept && old.certainty !== 'idea') throw new Error('This is already canon.');
    const change: StoryChange = accept ? { ...old, certainty: 'canon' } : { ...old, undone: true };
    const finish = async () => {
      await store.append(chatId, { ...message, changes: message.changes!.map(c => c.id === id ? change : c) });
      store.ctx.emit({ type: 'chat-change', chatId, messageId, change });
      return { paths: [change.path], change, value: change };
    };
    // The file is already in the story, so keeping it only settles the card.
    if (accept && old.kind === 'media') return finish();
    const data = await optional(fs.readFile(await undoPath(root, id), 'utf8'));
    if (!data && old.kind !== 'filed') throw new Error('Use the computer where Chad made this change to undo it.');
    if (old.kind === 'media') {
      if (!old.path.startsWith('assets/') && !old.path.startsWith('.gitscribe/cache/media/')) throw new Error('Invalid media path.');
    } else (await store.index.refresh()).get(change.path);
    const file = await projectPath(root, change.path);
    const undo: Undo = data ? JSON.parse(data) : await syncedFact(root, old, chatId, messageId, file);
    if (undo.kind === 'file') {
      if (accept || !(await untouched(file, undo.hash))) throw new Error(edited);
      await projectPath(root, '.gitscribe/trash');
      if (old.kind === 'media') {
        const trash = await projectPath(root, `.gitscribe/cache/trash/${id}-${path.basename(file)}`);
        await fs.mkdir(path.dirname(trash), { recursive: true });
        await fs.rename(file, trash);
      } else {
        await projectPath(root, path.posix.join(path.posix.dirname(change.path), FOLDER_META));
        await trashNode(root, change.path);
      }
    } else if (undo.kind === 'paths') {
      const { meta, body } = parseDoc(await fs.readFile(file, 'utf8'));
      if (accept || meta.id !== undo.docId || meta.status === 'Locked' || !samePaths(pathsOf(meta), undo.after)) throw new Error(edited);
      await atomicWrite(file, serializeDoc({ ...meta, choices: undo.before.choices, ending: undo.before.ending || undefined }, body));
    } else if (undo.kind === 'links') {
      const { meta, body } = parseDoc(await fs.readFile(file, 'utf8'));
      if (accept || meta.id !== undo.docId || meta.status === 'Locked') throw new Error(edited);
      const next = Object.fromEntries(Object.entries(undo.added).map(([field, names]) => [field, listOf(meta[field]).filter(n => !names.includes(n))]));
      await atomicWrite(file, serializeDoc({ ...meta, ...next }, body));
    } else if (undo.kind === 'picture') {
      const { meta, body } = parseDoc(await fs.readFile(file, 'utf8'));
      if (accept || meta.id !== undo.docId || meta.status === 'Locked' || meta[undo.field] !== undo.after) throw new Error(edited);
      await atomicWrite(file, serializeDoc({ ...meta, [undo.field]: undo.before }, body));
    } else {
      const raw = await fs.readFile(file, 'utf8');
      const { meta, body } = parseDoc(raw);
      if ((undo.docId && meta.id !== undo.docId) || meta.status === 'Locked') throw new Error(edited);
      let { at, length, before, body: saved } = undo;
      const fact = undo.fact;
      if (fact) {
        const bullet = old.certainty === 'canon' ? fact.bullet.replace(/^- \(idea/, '- (canon') : fact.bullet;
        saved = saved.slice(0, at + length - fact.bullet.length) + bullet + saved.slice(at + length);
        length += bullet.length - fact.bullet.length;
        const facts = section(body, 'Story facts');
        if (!facts || !body.slice(facts.start, facts.end).split(/\r?\n/).includes(bullet)) throw new Error(edited);
        const keepHeader = body.slice(facts.start, facts.end).replace(heading, '').replace(bullet, '').trim();
        if (accept || (fact.header && keepHeader)) {
          at += length - bullet.length;
          length = bullet.length;
          if (accept) before = bullet.replace(/^- \(idea/, '- (canon');
          else if (saved[at - 1] === '\n') { at--; length++; }
        }
      } else if (accept) throw new Error('Only a filed idea can become canon.');
      at = locate(saved, body, at, length);
      await atomicWrite(file, raw.slice(0, raw.length - body.length) + body.slice(0, at) + before + body.slice(at + length));
      if (fact) {
        try { await provenance(root, change, fact, chatId, messageId); }
        catch (error) { await atomicWrite(file, raw); throw error; }
      }
    }
    return finish();
  });
}
