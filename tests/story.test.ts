import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from 'docx';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DEFAULT_PREFS, type BrainRunner, type BrainTurn, type ChadEvent, type ChatMessage, type Module, type ModuleContext, type SendInput, type StoryApi, type ToolSource } from '../core/contract';
import { serializeDoc } from '../core/doc';
import { createDoc, createProject, readDoc, saveDoc } from '../core/project';
import { StoryIndex } from '../core/story';
import { createStoryModule } from '../electron/story';

let base: string, root: string;
let app: Module<StoryApi>;
let events: ChadEvent[];
let finish: (m: ChatMessage) => void;
let calls: BrainTurn[];
let run: BrainRunner['run'];
let ctx: ModuleContext;
const sources: ToolSource[] = [{ async tools() {
  return [{ name: 'who', description: 'Report the current turn', inputSchema: { type: 'object' },
    async call(_, { chatId, messageId }) { return { text: JSON.stringify({ chatId, messageId }) }; } }];
} }];
// The organizer runs beside every chat. Unless a test drives it, it reads everything and files nothing.
let organize: BrainRunner['run'];
let filed: BrainTurn[];
const skim: BrainRunner['run'] = async function* (turn) {
  const c = await client(turn);
  while (!(await tool(c, 'next_part', { filed: true })).finished);
  await c.close();
  yield { type: 'done' };
};
const runner: BrainRunner = { run(turn) {
  if (turn.instructions.startsWith('You are the organizer')) { filed.push(turn); return organize(turn); }
  calls.push(turn);
  return run(turn);
} };
const settled = () => vi.waitFor(async () => {
  const status = await app.api.filingStatus();
  expect(status).toMatchObject({ active: false, left: 0 });
}, { timeout: 10_000 });

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chad-story-'));
  root = path.join(base, 'story');
  await createProject(root, 'The Watch');
  events = [];
  calls = [];
  filed = [];
  organize = skim;
  let lock = Promise.resolve();
  ctx = {
    root: () => root, dataDir: path.join(base, 'local'), resourcesDir: base,
    prefs: { get: () => DEFAULT_PREFS, set: p => ({ ...DEFAULT_PREFS, ...p }) },
    secrets: { get: () => undefined, set() {} }, async openExternal() { throw new Error('Unexpected browser'); },
    async gitLocked(fn) { return fn(); },
    emit(event) { events.push(event); if (event.type === 'chat-done') finish(event.message); },
    async writeStory(fn, book = root) {
      const next = lock.then(() => fn(book!));
      lock = next.then(() => {}, () => {});
      const { paths, change, value } = await next;
      if (paths.length) ctx.emit({ type: 'story-changed', paths, change });
      return value;
    },
  };
  app = createStoryModule(ctx, { runner, sources });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.dispose();
  await fs.rm(base, { recursive: true, force: true });
});

async function send(chatId: string, text: string, extras: Partial<SendInput> = {}) {
  const { promise, resolve } = Promise.withResolvers<ChatMessage>();
  finish = resolve;
  const { user, assistant } = await app.api.sendMessage({ chatId, text, ...extras });
  const reply = await promise;
  expect(reply.id).toBe(assistant.id);
  expect(reply.status, reply.error).toBe('done');
  return { user, reply };
}

async function client(turn: BrainTurn) {
  const c = new Client({ name: 'test-brain', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(turn.mcp.url), {
    requestInit: { headers: { Authorization: `Bearer ${turn.mcp.token}` } },
  }));
  return c;
}

async function tool(c: Client, name: string, args: Record<string, unknown>, error?: RegExp) {
  const result = await c.callTool({ name, arguments: args });
  const text = (result.content as { text: string }[])[0].text;
  if (error) {
    expect(result.isError).toBe(true);
    expect(text).toMatch(error);
    return;
  }
  expect(result.isError, text).not.toBe(true);
  return JSON.parse(text);
}

it('finds a chapter 1 detail from chapter 30 in 500,000 words, re-indexing only changed documents', async () => {
  const intro = 'Ted carried a cobalt tooth beneath his coat.';
  const chapter = (i: number) => `Manuscript/chapter-${i}.md`;
  for (let i = 1; i <= 30; i++) {
    const passage = 'cold fog '.repeat(8334) + (i === 1 ? `\n## Secret\n${intro}\n## End\nFarewell.` : '');
    await fs.writeFile(path.join(root, chapter(i)), serializeDoc({ id: `scene-${i}`, title: `Chapter ${i}`, type: 'scene', synopsis: `Night ${i}` }, passage));
  }
  const ted = await createDoc(root, 'Characters', 'character', 'Ted');
  const inn = await createDoc(root, 'World/Locations', 'location', 'Pale Inn');
  const last = await readDoc(root, chapter(30));
  await saveDoc(root, { ...last, body: last.body + '[[Ted]] waited in the [[Pale Inn]].' });
  const { id } = await app.api.createChat();
  run = async function* (turn) {
    expect(turn.instructions).not.toContain(intro);
    expect(turn.instructions).toContain('Night 30');
    expect(turn.instructions).toContain(inn.meta.title);
    expect(turn.instructions).toContain(ted.meta.title);
    expect(Buffer.byteLength(turn.instructions.split('Story brief (partial):\n')[1])).toBeLessThan(16_384);
    const c = await client(turn);
    const read = vi.spyOn(fs, 'readFile');
    const [hit] = await tool(c, 'search_story', { query: 'cobalt tooth' });
    expect(hit.path).toBe(chapter(1));
    expect(hit.snippet).toContain(intro);
    expect((await tool(c, 'read_document', { path: hit.path, heading: 'Secret' })).text).toBe(`## Secret\n${intro}\n`);
    expect((await tool(c, 'read_document', { path: hit.path, offset: hit.offset, length: 12 })).text).toBe('cobalt tooth');
    expect((await tool(c, 'story_outline', { folder: 'Manuscript' })).documents.at(-1).title).toBe('Chapter 30');
    expect(await tool(c, 'lookup_sheet', { name: 'ted' })).toMatchObject({ scenes: [chapter(30), chapter(1)], backlinks: [chapter(30)] });
    expect((await tool(c, 'lookup_sheet', { name: 'Pale Inn' })).scenes).toEqual([chapter(30)]);
    expect(read.mock.calls.filter(([file]) => String(file).endsWith('.md'))).toHaveLength(0);
    await fs.writeFile(path.join(root, chapter(1)), 'An amber tooth instead.');
    expect(await tool(c, 'search_story', { query: 'cobalt' })).toEqual([]);
    expect((await tool(c, 'search_story', { query: 'amber tooth' }))[0].path).toBe(chapter(1));
    expect(read.mock.calls.filter(([file]) => String(file).endsWith('.md'))).toHaveLength(1);
    await fs.unlink(path.join(root, chapter(1)));
    expect(await tool(c, 'search_story', { query: 'amber tooth' })).toEqual([]);
    await c.close();
    yield { type: 'delta', text: hit.snippet };
    yield { type: 'done' };
  };
  expect((await send(id, 'In Chapter 30, what did Ted carry?')).reply.text).toContain(intro);
});

it('finds a half-remembered passage and says the match is partial', async () => {
  const index = new StoryIndex(root);
  const letter = await createDoc(root, 'Manuscript', 'scene', 'Chapter 1');
  await saveDoc(root, { ...letter, body: 'Tom sealed the furious letter and burned his hand on the wax.' });
  const other = await createDoc(root, 'Manuscript', 'scene', 'Chapter 2');
  await saveDoc(root, { ...other, body: 'Tom ate soup. '.repeat(400) });
  await index.refresh();
  const [hit] = index.search('Tom angry letter');
  expect(hit).toMatchObject({ path: letter.path, partial: true });
  expect(hit.snippet).toContain('furious letter');
  expect(index.search('furious letter')[0]).not.toHaveProperty('partial');
  expect(index.search('zeppelin')).toEqual([]);
});

it('keeps the opening and the newest chapters in the brief of a very long book', async () => {
  for (let i = 1; i <= 300; i++) {
    await fs.writeFile(path.join(root, `Manuscript/chapter-${i}.md`),
      serializeDoc({ id: `scene-${i}`, title: `Chapter ${i}`, type: 'scene', synopsis: `What happens on night ${i}, told slowly and at some length` }, 'Fog.'));
  }
  const brief = (await new StoryIndex(root).refresh()).brief();
  expect(brief).toContain('Chapter 1: What');
  expect(brief).toContain('Chapter 300: What');
  expect(brief).not.toContain('Chapter 120: What');
  expect(brief).toMatch(/… \d+ more in story_outline …/);
  expect(Buffer.byteLength(brief)).toBeLessThan(16_384);
});

it('still opens and continues a chat whose last line was cut off by a crash', async () => {
  const { id } = await app.api.createChat();
  run = async function* () { yield { type: 'delta', text: 'Reply.' }; yield { type: 'done' }; };
  await send(id, 'Before the crash');
  await fs.appendFile(path.join(root, '.gitscribe/chats', id, 'messages.jsonl'), '{"id":"half","role":"user","text":"lost in th');
  await app.dispose();
  app = createStoryModule(ctx, { runner, sources });
  expect((await app.api.readChat(id)).map(m => m.text)).toEqual(['Before the crash', 'Reply.']);
  await send(id, 'After the crash');
  await app.dispose();
  app = createStoryModule(ctx, { runner, sources });
  expect((await app.api.readChat(id)).map(m => m.text)).toEqual(['Before the crash', 'Reply.', 'After the crash', 'Reply.']);
});

it('Chad saves a manuscript word for word and answers, while the organizer files all of it across full contexts', async () => {
  await fs.writeFile(path.join(root, 'Manuscript/chapter-1.md'), serializeDoc({ id: 'blank', title: 'Chapter 1', type: 'text' }, '')); // the blank page of a new story
  const chapters = Array.from({ length: 5 }, (_, i) => `Chapter ${i + 1}\n\n${`Tom counted wave ${i + 1}. `.repeat(1500)}`);
  const file = await app.api.attachFile(new TextEncoder().encode(chapters.join('\n\n')), 'Novel.txt', 'text/plain');
  const { id } = await app.api.createChat();
  run = async function* (turn) {
    expect(turn.prompt).toContain(file.path);
    expect(turn.prompt.length).toBeLessThan(6000); // the novel itself is never in the prompt
    const c = await client(turn);
    const names = (await c.listTools()).tools.map(t => t.name);
    expect(names).toContain('write_prose');
    expect(names).not.toContain('build_sheets');
    expect((await tool(c, 'import_text', { source: file.path, kind: 'manuscript', title: 'Novel' })).total).toBe(5);
    await c.close();
    yield { type: 'delta', text: 'It is in the book.' };
    yield { type: 'done' };
  };
  organize = async function* (turn) {
    if (filed.length > 1) {
      expect(turn.threadId).toBeNull(); // the last context was full, so this is a fresh one
      expect(turn.instructions).toContain('Tom');
    }
    const c = await client(turn);
    const names = (await c.listTools()).tools.map(t => t.name);
    expect(names).not.toContain('write_prose');
    await tool(c, 'correct_sheet', { path: 'Manuscript/chapter-1.md', oldText: 'Tom', newText: 'Tim', summary: 'x' }, /Only Chad/);
    // Each round only manages a few pieces before its context is full.
    for (let i = 0; i < 4; i++) {
      const part = await tool(c, 'next_part', { filed: i > 0, synopsis: 'Tom counts.' });
      if (part.finished || i === 3) break;
      if (part.kind === 'page') await tool(c, 'build_sheets', { sheets: [
        { name: 'Tom', type: 'character', role: 'Hero', about: 'Counts waves.', facts: [{ fact: `Counted during ${part.title}`, asOf: part.title }] },
      ] });
    }
    await c.close();
    yield { type: 'thread', threadId: `t${filed.length}` };
    yield { type: 'usage', contextTokens: 90_000, contextWindow: 100_000 };
    yield { type: 'done' };
  };
  const { reply } = await send(id, '', { attachments: [file] });
  expect(reply.text).toBe('It is in the book.');
  await settled();
  expect(filed.length).toBeGreaterThan(1);
  const names = await fs.readdir(path.join(root, 'Manuscript'));
  for (let i = 1; i <= 5; i++) {
    const found = names.filter((f) => f.startsWith(`chapter-${i}`));
    expect(found).toHaveLength(1); // so the blank page of the new story is gone
    const doc = await readDoc(root, `Manuscript/${found[0]}`);
    expect(`Chapter ${i}\n\n${doc.body}`.trim()).toBe(chapters[i - 1].trim());
    expect(doc.meta.synopsis).toBe('Tom counts.');
  }
  const tom = await readDoc(root, 'Characters/tom.md');
  expect(tom.meta.role).toBe('Hero');
  for (let i = 1; i <= 5; i++) expect(tom.body.match(new RegExp(`Counted during Chapter ${i}\\b`, 'g'))).toHaveLength(1);
  // The organizer's cards sit on Chad's reply, where they can be undone.
  const cards = (await app.api.readChat(id)).at(-1)!.changes!;
  expect(cards.filter((c) => c.docType === 'scene')).toHaveLength(5);
  expect(cards.some((c) => c.title === 'Tom' && c.kind === 'created')).toBe(true);
  expect((await app.api.listChats())[0].title).toBe('Novel');
});

it('uses the chat’s own agent to organize unless another is chosen, reads new writing, and skips small talk', async () => {
  const { id } = await app.api.createChat();
  await app.api.updateChat(id, { brain: 'claude', model: 'opus', effort: 'high' });
  const seen: unknown[] = [];
  organize = async function* (turn) {
    const c = await client(turn);
    for (let part = await tool(c, 'next_part', {}); !part.finished; part = await tool(c, 'next_part', { filed: true })) seen.push(part);
    await c.close();
    yield { type: 'done' };
  };
  run = async function* (turn) {
    const c = await client(turn);
    await tool(c, 'create_document', { title: 'Chapter 1', type: 'scene', text: 'Tom lit the lamp.' });
    await c.close();
    yield { type: 'done' };
  };
  await send(id, 'Write the opening with Tom at the lamp.');
  await settled();
  expect(filed.map((t) => [t.brain, t.model, t.effort])).toEqual([['claude', 'opus', 'high']]);
  expect(seen).toMatchObject([{ kind: 'page', text: expect.stringContaining('Tom lit the lamp.') }, { kind: 'chat', exchanges: [{ writer: 'Write the opening with Tom at the lamp.' }] }]);
  run = async function* () { yield { type: 'done' }; };
  await send(id, 'Thanks!');
  await settled();
  expect(filed).toHaveLength(1);
  ctx.prefs.get = () => ({ ...DEFAULT_PREFS, organizer: { brain: 'chatgpt', model: 'small', effort: 'low' } });
  await send(id, 'Tom has a brother called Dell.');
  await settled();
  expect(filed.at(-1)).toMatchObject({ brain: 'chatgpt', model: 'small', effort: 'low' });
  expect(calls.at(-1)).toMatchObject({ brain: 'claude', model: 'opus', effort: 'high' });
});

it('credits filed facts to the message they came from', async () => {
  const { id } = await app.api.createChat();
  run = async function* () { yield { type: 'done' }; };
  organize = async function* () { yield { type: 'error', message: 'Offline', kind: 'other' }; };
  await send(id, 'Tom has a brother called Dell.');
  await vi.waitFor(async () => expect((await app.api.filingStatus()).error).toBe('Offline'));
  organize = async function* (turn) {
    const c = await client(turn);
    expect((await tool(c, 'next_part', {})).exchanges).toHaveLength(2); // both read together
    await tool(c, 'build_sheets', { sheets: [{ type: 'character', name: 'Dell', facts: [{ fact: 'Lost two fingers.' }] }] });
    await tool(c, 'next_part', { filed: true });
    await c.close();
    yield { type: 'done' };
  };
  await send(id, 'Dell lost two fingers as a boy.');
  await settled();
  const messages = await app.api.readChat(id);
  expect(messages[1].changes).toBeUndefined();
  expect(messages[3].changes).toMatchObject([{ title: 'Dell' }]);
});

it('keeps the organizer’s work after a failure or a restart and finishes it later', async () => {
  const { id } = await app.api.createChat();
  run = async function* () { yield { type: 'delta', text: 'Got it.' }; yield { type: 'done' }; };
  organize = async function* () { yield { type: 'error', message: 'You’ve reached your ChatGPT limit.', kind: 'limit' }; };
  const { reply } = await send(id, 'Tom has a brother called Dell.');
  expect(reply.status).toBe('done'); // the chat is not affected
  await vi.waitFor(async () => expect(await app.api.filingStatus()).toEqual({ active: false, label: '', left: 1, error: 'You’ve reached your ChatGPT limit.' }));
  expect(filed).toHaveLength(1); // it does not hammer a limit
  await app.dispose();
  organize = skim;
  app = createStoryModule(ctx, { runner, sources });
  await app.api.listChats();
  await settled();
  expect(filed).toHaveLength(2);
});

it('accepts Word files and Windows text, and explains formats it cannot read', async () => {
  const word = await Packer.toBuffer(new Document({ sections: [{ children: [
    new Paragraph({ text: 'Chapter 1', heading: HeadingLevel.HEADING_1 }),
    new Paragraph({ children: [new TextRun('She said '), new TextRun({ text: 'never', italics: true }), new TextRun('.')] }),
  ] }] }));
  const doc = await app.api.attachFile(new Uint8Array(word), 'My Novel.docx', '');
  expect(doc).toMatchObject({ name: 'My Novel.docx', mime: 'text/markdown' });
  expect(await fs.readFile(path.join(root, doc.path), 'utf8')).toBe('# Chapter 1\n\nShe said *never*.');
  const old = await app.api.attachFile(new Uint8Array([0x93, 0x48, 0x69, 0x94, 0x20, 0x63, 0x61, 0x66, 0xe9]), 'old.txt', 'text/plain');
  expect(await fs.readFile(path.join(root, old.path), 'utf8')).toBe('“Hi” café');
  await expect(app.api.attachFile(new Uint8Array([1]), 'book.pdf', 'application/pdf')).rejects.toThrow('Word document');
});

it('rejects untrusted hosts, origins, credentials, traversal and a token after its turn', async () => {
  const { id } = await app.api.createChat();
  let who: unknown;
  run = async function* (turn) {
    const { url, token } = turn.mcp;
    expect(new URL(url).hostname).toBe('127.0.0.1');
    expect((await fetch(url, { method: 'POST' })).status).toBe(401);
    const Authorization = `Bearer ${token}`;
    expect((await fetch(url, { method: 'POST', headers: { Authorization, Origin: 'https://elsewhere.invalid' } })).status).toBe(403);
    const { promise, resolve, reject } = Promise.withResolvers<number | undefined>();
    http.get(url, { headers: { Authorization, Host: 'evil.invalid' } }, res => { resolve(res.statusCode); res.resume(); }).on('error', reject);
    expect(await promise).toBe(403);
    const c = await client(turn);
    expect((await c.listTools()).tools.map(t => t.name)).toContain('who');
    who = await tool(c, 'who', {});
    await tool(c, 'read_document', { path: '../outside.md' }, /not found/);
    await tool(c, 'create_document', { title: 'escape', type: 'scene', folder: '../outside' }, /folder/);
    await c.close();
    yield { type: 'done' };
  };
  const { reply } = await send(id, 'hello');
  expect(who).toEqual({ chatId: id, messageId: reply.id });
  const { url, token } = calls[0].mcp;
  expect((await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
  await expect(app.api.readChat('../outside')).rejects.toThrow();
  await expect(app.api.sendMessage({ chatId: id, text: 'bad', attachments: [{ path: 'assets/../../outside', name: 'x', mime: 'image/png' }] })).rejects.toThrow();
});

it('refuses ambiguous or missing edits; undo preserves other edits and refuses a changed passage', async () => {
  const { id } = await app.api.createChat();
  const doc = await createDoc(root, 'Manuscript', 'scene', 'Lake');
  await saveDoc(root, { ...doc, body: 'Ice. Ice. The fox slept. Snow fell.' });
  run = async function* (turn) {
    const c = await client(turn);
    const input = { path: doc.path, summary: 'Changed the weather', newText: 'Rain' };
    await tool(c, 'replace_passage', { ...input, oldText: 'Ice' }, /more than once/);
    await tool(c, 'replace_passage', { ...input, oldText: 'Pond' }, /not found/);
    await tool(c, 'write_prose', { path: doc.path, summary: 'Overwrite', mode: 'replace', text: 'gone' }, /does not match/);
    await tool(c, 'replace_passage', { ...input, oldText: 'Snow' });
    await tool(c, 'replace_passage', { ...input, oldText: 'fox', newText: 'wolf' });
    await tool(c, 'write_prose', { path: doc.path, summary: 'Added a line', mode: 'append', text: 'Night came.' });
    await c.close();
    yield { type: 'done' };
  };
  const { reply } = await send(id, 'Change the scene');
  const [rain, wolf, night] = reply.changes!;
  const changed = await readDoc(root, doc.path);
  expect(changed.body.trim()).toBe('Ice. Ice. The wolf slept. Rain fell.\n\nNight came.');
  await saveDoc(root, { ...changed, body: 'Prelude. ' + changed.body.replace('wolf', 'bear') + '\nEpilogue.' });
  await app.api.undoChange(id, reply.id, rain.id);
  await expect(app.api.undoChange(id, reply.id, wolf.id)).rejects.toThrow(/changed/);
  await app.api.undoChange(id, reply.id, night.id);
  expect((await readDoc(root, doc.path)).body.trim()).toBe('Prelude. Ice. Ice. The bear slept. Snow fell.\n\nEpilogue.');
  expect((await app.api.readChat(id))[1].changes?.[0].undone).toBe(true);
});

it('restores a deletion in place and undoes a new document without touching another file', async () => {
  const { id } = await app.api.createChat();
  const doc = await createDoc(root, 'Manuscript', 'scene', 'Night');
  await saveDoc(root, { ...doc, body: 'The very last train.' });
  run = async function* (turn) {
    const c = await client(turn);
    await tool(c, 'replace_passage', { path: doc.path, oldText: 'very ', newText: '', summary: 'Cut very' });
    await tool(c, 'create_document', { title: 'Spare', type: 'note', text: 'Blue.' });
    await c.close();
    yield { type: 'done' };
  };
  const { reply } = await send(id, 'Cut and save');
  const [cut, note] = reply.changes!;
  const changed = await readDoc(root, doc.path);
  expect(changed.body.trim()).toBe('The last train.');
  await saveDoc(root, { ...changed, body: 'After dark. ' + changed.body });
  await app.api.undoChange(id, reply.id, cut.id);
  await app.api.undoChange(id, reply.id, note.id);
  expect((await readDoc(root, doc.path)).body.trim()).toBe('After dark. The very last train.');
  await expect(readDoc(root, note.path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps a chat small however many cards are added to one reply, and loses none of it', async () => {
  const { id } = await app.api.createChat();
  run = async function* () { yield { type: 'delta', text: 'Filed. '.repeat(100) }; yield { type: 'done' }; };
  organize = async function* (turn) {
    const c = await client(turn);
    await tool(c, 'next_part', {});
    for (let i = 0; i < 60; i++) await tool(c, 'build_sheets', { sheets: [{ type: 'character', name: `Person ${i}`, about: 'Lives here.' }] });
    await tool(c, 'next_part', { filed: true });
    await c.close();
    yield { type: 'done' };
  };
  await send(id, 'Here are sixty people who live in the town.');
  await settled();
  const file = path.join(root, '.gitscribe/chats', id, 'messages.jsonl');
  const messages = await app.api.readChat(id);
  const size = JSON.stringify(messages).length;
  expect(messages.at(-1)!.changes).toHaveLength(60);
  expect((await fs.stat(file)).size).toBeLessThan(Math.max(80_000, size * 2.5));
  // A log that grew before this was fixed shrinks with the next message.
  const line = (await fs.readFile(file, 'utf8')).trimEnd().split('\n').at(-1)!;
  await fs.appendFile(file, `${line}\n`.repeat(200));
  organize = async function* () { yield { type: 'done' }; };
  await send(id, 'Thanks!');
  expect((await fs.stat(file)).size).toBeLessThan(size * 2.5);
  expect((await app.api.readChat(id)).slice(0, 2)).toEqual(messages);
});

it('connects people on new and existing sheets, says when nothing is new, and undoes only what it added', async () => {
  const { id } = await app.api.createChat();
  run = async function* () { yield { type: 'done' }; };
  organize = async function* (turn) {
    const c = await client(turn);
    await tool(c, 'next_part', {});
    const sheets = (rows: object[]) => tool(c, 'build_sheets', { sheets: rows.map((row) => ({ type: 'character', ...row })) });
    await sheets([{ name: 'Ada', love_interests: ['Tom'] }, { name: 'Tom' }]);
    expect((await sheets([{ name: 'Tom', love_interests: ['Ada', 'Tom'], allies: ['Bo', 'bo'], relationships: ['Cy: brother'] }]))[0].status).toBe('updated');
    expect((await sheets([{ name: 'Tom', allies: ['BO'], relationships: ['Cy: older brother'] }]))[0].status).toBe('already there');
    expect((await tool(c, 'lookup_sheet', { name: 'Tom' })).backlinks).toContain('Characters/ada.md');
    await tool(c, 'next_part', { filed: true });
    await c.close();
    yield { type: 'done' };
  };
  const { reply } = await send(id, 'Ada and Tom are in love, and Bo is on his side.');
  await settled();
  const tom = async () => (await readDoc(root, 'Characters/tom.md')).meta;
  expect((await readDoc(root, 'Characters/ada.md')).meta.love_interests).toEqual(['Tom']);
  expect(await tom()).toMatchObject({ love_interests: ['Ada'], allies: ['Bo'], relationships: ['Cy: brother'] });
  const card = (await app.api.readChat(id)).at(-1)!.changes!.at(-1)!;
  expect(card.summary).toBe('Connected to Ada, Bo, Cy');
  const doc = await readDoc(root, 'Characters/tom.md');
  await saveDoc(root, { ...doc, meta: { ...doc.meta, allies: ['Bo', 'Dee'] } });
  await app.api.undoChange(id, reply.id, card.id);
  const after = await tom();
  expect([after.love_interests, after.allies, after.relationships]).toEqual([undefined, ['Dee'], undefined]);
});

it('puts an attached picture on a sheet, refuses anything that is not one, and takes it back', async () => {
  const { id } = await app.api.createChat();
  const ada = await createDoc(root, 'Characters', 'character', 'Ada');
  await fs.mkdir(path.join(root, 'assets'), { recursive: true });
  for (const name of ['ada.png', 'new ada.png']) await fs.writeFile(path.join(root, 'assets', name), 'pixels');
  run = async function* (turn) {
    const c = await client(turn);
    await tool(c, 'set_picture', { path: 'Manuscript/start-here.md', image: 'assets/ada.png' }, /Only sheets/);
    await tool(c, 'set_picture', { path: ada.path, image: 'assets/gone.png' }, /not in the story/);
    await tool(c, 'set_picture', { path: ada.path, image: 'gitscribe.json' }, /picture file/);
    await tool(c, 'set_picture', { path: ada.path, image: 'assets/../../out.png' }, /.+/);
    expect(await tool(c, 'set_picture', { path: ada.path, image: 'assets/ada.png' })).toEqual({ status: 'saved' });
    expect(await tool(c, 'set_picture', { path: ada.path, image: 'assets/ada.png' })).toEqual({ status: 'already set' });
    await tool(c, 'set_picture', { path: ada.path, image: 'assets/new ada.png' });
    await c.close();
    yield { type: 'done' };
  };
  const { reply } = await send(id, 'Use this picture for Ada');
  expect(reply.changes!.map((c) => c.summary)).toEqual(['Added a picture', 'Changed the picture']);
  const portrait = async () => (await readDoc(root, ada.path)).meta.portrait;
  expect(await portrait()).toBe('../assets/new%20ada.png');
  await expect(app.api.undoChange(id, reply.id, reply.changes![0].id)).rejects.toThrow('changed');
  await app.api.undoChange(id, reply.id, reply.changes![1].id);
  expect(await portrait()).toBe('../assets/ada.png');
  await app.api.undoChange(id, reply.id, reply.changes![0].id);
  expect(await portrait()).toBeUndefined();
});

it('lets Chad write and connect an adventure, tells both agents its shape, and undoes choices one page at a time', async () => {
  const { id } = await app.api.createChat();
  const start = await createDoc(root, 'Manuscript', 'scene', 'Cave mouth');
  await saveDoc(root, { ...start, body: 'You stand at the cave.' });
  await fs.unlink(path.join(root, 'Manuscript/start-here.md'));
  let dark = '', out = '';
  run = async function* (turn) {
    expect(turn.instructions).not.toContain('This is an ADVENTURE BOOK');
    const c = await client(turn);
    dark = (await tool(c, 'create_document', { title: 'The dark', type: 'scene', text: 'It is dark.' })).path;
    out = (await tool(c, 'create_document', { title: 'Home', type: 'scene', text: 'You go home.' })).path;
    const pages = [
      { path: start.path, choices: [{ text: 'Go in', to: dark }, { text: 'Go home', to: out }] },
      { path: dark, choices: [{ text: 'Shout' }] },
      { path: out, choices: [], ending: true },
    ];
    expect((await tool(c, 'set_choices', { pages })).map((r: { status: string }) => r.status)).toEqual(['saved', 'saved', 'saved']);
    expect((await tool(c, 'set_choices', { pages }))[0].status).toBe('already set');
    await tool(c, 'set_choices', { pages: [{ path: 'Characters/none.md', choices: [] }] }, /not found/);
    const map = await tool(c, 'adventure_map', {});
    expect(map).toMatchObject({ totalPages: 3, endings: 1, start: start.path, unfinished: [{ path: dark }] });
    expect(map.pages[0].choices).toEqual([{ text: 'Go in', to: dark }, { text: 'Go home', to: out }]);
    await c.close();
    yield { type: 'done' };
  };
  const { reply } = await send(id, 'Write a branching cave story.');
  await settled();
  const cards = reply.changes!;
  expect(cards.map((c) => c.summary)).toEqual(['Created The dark', 'Created Home', 'Set 2 choices', 'Set 1 choice', 'Marked as an ending']);
  run = async function* (turn) { expect(turn.instructions).toContain('ADVENTURE BOOK: the reader chooses what happens next. 3 pages, 1 endings, 1 things unfinished'); yield { type: 'done' }; };
  await send(id, 'What is left to do in this book?');
  await settled();
  expect(filed.at(-1)!.instructions).toContain('ADVENTURE BOOK');
  // Words typed since do not get in the way of undoing the choices, and stay.
  const typed = await readDoc(root, start.path);
  await saveDoc(root, { ...typed, body: 'You stand at the wet cave.' });
  await app.api.undoChange(id, reply.id, cards[2].id);
  expect((await readDoc(root, start.path)).body.trim()).toBe('You stand at the wet cave.');
  expect((await readDoc(root, start.path)).meta.choices).toBeUndefined();
  // A page Chad made can still be taken back after it was connected.
  await app.api.undoChange(id, reply.id, cards[0].id);
  await expect(readDoc(root, dark)).rejects.toMatchObject({ code: 'ENOENT' });
  // Choices the writer has changed are the writer's.
  const home = await readDoc(root, out);
  await saveDoc(root, { ...home, meta: { ...home.meta, ending: undefined, choices: [{ text: 'Wake up' }] } });
  await expect(app.api.undoChange(id, reply.id, cards[4].id)).rejects.toThrow(/changed/);
});

it('accepts a picture, keeps its file, and can still undo it afterwards', async () => {
  const picture: ToolSource = { async tools() {
    return [{ name: 'draw', description: 'Draw', inputSchema: { type: 'object' }, async call(_args, turn) {
      await fs.writeFile(path.join(root, 'assets/moon.png'), 'pixels');
      turn.addChange({ id: 'moon', kind: 'media', path: 'assets/moon.png', title: 'Moon', docType: 'image', summary: 'Saved image.', certainty: 'idea' });
      return { text: '{}' };
    } }];
  } };
  await app.dispose();
  app = createStoryModule(ctx, { runner, sources: [picture] });
  const { id } = await app.api.createChat();
  run = async function* (turn) {
    const c = await client(turn);
    await tool(c, 'draw', {});
    await c.close();
    yield { type: 'done' };
  };
  const { reply } = await send(id, 'Draw the moon');
  expect(await app.api.acceptIdea(id, reply.id, 'moon')).toMatchObject({ certainty: 'canon' });
  expect((await app.api.readChat(id)).at(-1)!.changes).toMatchObject([{ id: 'moon', certainty: 'canon' }]);
  expect(await fs.readFile(path.join(root, 'assets/moon.png'), 'utf8')).toBe('pixels');
  await app.api.undoChange(id, reply.id, 'moon');
  await expect(fs.access(path.join(root, 'assets/moon.png'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('creates a sheet, files dated facts with provenance and accepts then undoes an idea without removing later facts', async () => {
  const { id } = await app.api.createChat();
  run = async function* () { yield { type: 'done' }; };
  organize = async function* (turn) {
    const c = await client(turn);
    expect((await tool(c, 'next_part', {})).exchanges[0].writer).toContain('Ted');
    const [sheet] = await tool(c, 'build_sheets', { sheets: [{ type: 'character', name: 'Ted', about: 'Youngest child.' }] });
    const p = { path: sheet.path, fact: 'He left for love.', asOf: 'Chapter 7', certainty: 'idea', summary: 'Added a motive' };
    await tool(c, 'file_fact', p);
    await tool(c, 'file_fact', p, /already/);
    await tool(c, 'file_fact', { ...p, fact: 'He boarded a ship.', certainty: 'canon' });
    const lookup = await tool(c, 'lookup_sheet', { name: 'Ted' });
    expect(lookup.facts).toContain('- (idea, as of Chapter 7) He left for love.');
    expect((await tool(c, 'next_part', { filed: true })).finished).toBe(true);
    await c.close();
    yield { type: 'done' };
  };
  const { reply } = await send(id, 'Ted is the youngest child in the family.');
  await settled();
  const [sheet, idea] = (await app.api.readChat(id)).at(-1)!.changes!;
  const log = (await fs.readFile(path.join(root, '.gitscribe/facts.jsonl'), 'utf8')).trim().split('\n');
  expect(JSON.parse(log[0])).toMatchObject({ chatId: id, messageId: reply.id, changeId: idea.id, certainty: 'idea' });
  // Simulate the other computer: provenance synced, cache ignored.
  await fs.unlink(path.join(root, '.gitscribe/cache/undo', `${idea.id}.json`));
  await app.api.acceptIdea(id, reply.id, idea.id);
  expect((await readDoc(root, sheet.path)).body).toContain('(canon, as of Chapter 7) He left for love.');
  await app.api.undoChange(id, reply.id, idea.id);
  const after = await readDoc(root, sheet.path);
  expect(after.body).not.toContain('for love');
  expect(after.body).toContain('## Story facts');
  expect(after.body).toContain('He boarded a ship.');
  await expect(app.api.undoChange(id, reply.id, sheet.id)).rejects.toThrow(/changed/);
});

it('compacts with tools before a fresh thread, preserves every message and recovers across brains and computers', async () => {
  const { id } = await app.api.createChat();
  const doc = await createDoc(root, 'Characters', 'character', 'Ted');
  const file = await app.api.attachFile(new Uint8Array([1, 2]), 'Photo.png', 'image/png');
  const text = '  First words, exactly.\nThe lock is ivory.  ';
  const passage = { text: 'The lock', path: doc.path, before: '', after: ' is ivory', title: 'Ted', docId: doc.meta.id };
  run = async function* (turn) {
    const i = calls.length;
    if (i === 1) {
      expect(turn.images).toEqual([path.join(root, file.path)]);
      expect(turn.prompt).toContain('The lock');
      yield { type: 'thread', threadId: 'local-thread' };
      yield { type: 'delta', text: 'Got ' };
      yield { type: 'delta', text: 'it.' };
      yield { type: 'usage', contextTokens: 85000, contextWindow: 100000 };
    } else if (i === 2) {
      expect(turn.threadId).toBe('local-thread');
      expect(turn.prompt).toMatch(/rolling memory/);
      yield { type: 'delta', text: 'Rolling memory: ivory.' };
    } else if (i === 4) {
      expect(turn.threadId).toBe('resumed-3');
      yield { type: 'thread-lost' };
      return;
    } else {
      expect(turn.threadId).toBeNull();
      expect(turn.prompt).toContain('Rolling memory: ivory.');
      expect(turn.prompt).toContain('Got it.');
      yield { type: 'thread', threadId: `resumed-${i}` };
      yield { type: 'delta', text: `Answer ${i}` };
    }
    yield { type: 'done' };
  };
  const first = await send(id, text, { attachments: [file], passage });
  expect(first.reply.text).toBe('Got it.');
  expect(events.filter(e => e.type === 'chat-compacting').map(e => e.active)).toEqual([true, false]);
  await send(id, 'Next');
  await send(id, 'Resume');
  await app.api.updateChat(id, { brain: 'claude' });
  await send(id, 'Use Claude');
  expect(calls.at(-1)?.brain).toBe('claude');
  await app.dispose();
  app = createStoryModule({ ...ctx, dataDir: path.join(base, 'other') }, { runner, sources });
  await send(id, 'On laptop');
  expect((await app.api.readChat(id)).map(m => m.text)).toEqual([text, 'Got it.', 'Next', 'Answer 3', 'Resume', 'Answer 5', 'Use Claude', 'Answer 6', 'On laptop', 'Answer 7']);
  const folder = path.join(root, '.gitscribe/chats', id);
  for (const name of await fs.readdir(folder)) {
    expect(await fs.readFile(path.join(folder, name), 'utf8')).not.toMatch(/local-thread|resumed-\d/);
  }
  expect(new Set(calls.map(t => t.mcp.token)).size).toBeGreaterThan(5);
  await app.api.updateChat(id, { title: 'Lock', archived: true });
  const [hit] = await app.api.searchChats('first words');
  expect(hit.chatTitle).toBe('Lock');
  const other = await app.api.createChat();
  run = async function* (turn) {
    const c = await client(turn);
    expect(await tool(c, 'search_chats', { query: 'first words' })).toEqual([hit]);
    const rows = await tool(c, 'read_messages', { chatId: id, messageId: hit.messageId, radius: 1 });
    expect(rows.map((m: ChatMessage) => m.text)).toEqual([text, 'Got it.']);
    await c.close();
    yield { type: 'done' };
  };
  await send(other.id, 'What was the lock made of?');
});

it('keeps Chad and the organizer working in two books and two chats at once, each in its own', async () => {
  const first = root, second = path.join(base, 'second');
  await createProject(second, 'The Tide');
  const gates = { fog: Promise.withResolvers<void>(), tide: Promise.withResolvers<void>(), side: Promise.withResolvers<void>() };
  run = async function* (turn) {
    const name = (['fog', 'tide', 'side'] as const).find(n => turn.prompt.includes(`about ${n}`))!;
    yield { type: 'delta', text: `${name} one` };
    await gates[name].promise;
    const c = await client(turn);
    await tool(c, 'create_document', { title: `The ${name}`, type: 'scene', text: `All about ${name}.` });
    await c.close();
    yield { type: 'delta', text: `, ${name} two` };
    yield { type: 'done' };
  };
  finish = () => undefined;
  const wait = (id: string) => vi.waitFor(() => {
    const event = events.find(e => e.type === 'chat-done' && e.chatId === id);
    if (event?.type !== 'chat-done') throw new Error('not yet');
    return event;
  }, { timeout: 10_000 });
  const fog = await app.api.createChat(), side = await app.api.createChat();
  await app.api.sendMessage({ chatId: fog.id, text: 'Write a page about fog please' });
  await app.api.sendMessage({ chatId: side.id, text: 'Write a page about side please' });
  root = second;
  const tide = await app.api.createChat();
  expect((await app.api.listChats()).map(c => c.id)).toEqual([tide.id]);
  await app.api.sendMessage({ chatId: tide.id, text: 'Write a page about tide please' });
  // The book left behind finishes while the other is open and still busy.
  gates.fog.resolve();
  expect(await wait(fog.id)).toMatchObject({ root: first, message: { status: 'done', text: 'fog one, fog two' } });
  gates.tide.resolve();
  expect(await wait(tide.id)).toMatchObject({ root: second, message: { status: 'done' } });
  // An attachment for the first book, chosen just before leaving it.
  const file = await app.api.attachFile(new TextEncoder().encode('notes'), 'notes.txt', 'text/plain', first);
  expect(await fs.readFile(path.join(first, file.path), 'utf8')).toBe('notes');
  root = first;
  gates.side.resolve();
  await wait(side.id);
  await settled();
  root = second;
  await settled();
  expect((await fs.readdir(path.join(first, 'Manuscript'))).filter(f => f.startsWith('the-')).sort()).toEqual(['the-fog.md', 'the-side.md']);
  expect((await fs.readdir(path.join(second, 'Manuscript'))).filter(f => f.startsWith('the-'))).toEqual(['the-tide.md']);
  expect((await app.api.readChat(tide.id)).at(-1)).toMatchObject({ text: 'tide one, tide two', status: 'done' });
  await expect(app.api.readChat(fog.id)).rejects.toThrow('could not be found');
  for (const e of events) if ('chatId' in e) expect(e.root).toBe(e.chatId === tide.id ? second : first);
});

it('stops an active reply, keeps the partial text and blocks overlapping turns in one chat', async () => {
  const { id } = await app.api.createChat();
  const started = Promise.withResolvers<void>();
  run = async function* ({ signal }) {
    yield { type: 'delta', text: 'Halfway' };
    started.resolve();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    yield { type: 'done' };
  };
  const result = Promise.withResolvers<ChatMessage>();
  finish = result.resolve;
  await app.api.sendMessage({ chatId: id, text: 'Write something' });
  await started.promise;
  await expect(app.api.sendMessage({ chatId: id, text: 'Again' })).rejects.toThrow(/stop/);
  await app.api.stopTurn(id);
  expect(await result.promise).toMatchObject({ text: 'Halfway', status: 'stopped' });
  expect((await app.api.readChat(id))[1]).toMatchObject({ text: 'Halfway', status: 'stopped' });
});
