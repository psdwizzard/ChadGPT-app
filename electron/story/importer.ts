// Saves large pasted or attached text into the story word for word. The organizer then reads it.
import fs from 'node:fs/promises';
import { countWords } from '../../core/doc';
import { readDoc, trashNode } from '../../core/project';
import { plainToMarkdown, splitManuscript } from '../../core/story/import';
import type { ToolCallContext } from '../../core/contract';
import { connectPeople, create, edit, type Links } from './changes';
import type { Organizer } from './organizer';
import { attachmentPath, optional, StoryStore } from './storage';

/** `message:<id>` is text typed or pasted straight into this chat; anything else is an attached file. */
export async function readSource(store: StoryStore, chatId: string, source: string) {
  if (source.startsWith('message:')) {
    const log = await store.log(chatId);
    const at = log.positions.get(source.slice(8));
    if (at === undefined) throw new Error('That message is not in this chat.');
    return plainToMarkdown(log.messages[at].text);
  }
  const text = await fs.readFile(await attachmentPath(store.root, { path: source, name: source, mime: '' }), 'utf8');
  if (/\.md$/i.test(source)) return text;
  if (/\.(txt|csv|json)$/i.test(source)) return plainToMarkdown(text);
  throw new Error('Only text can be read this way.');
}

function between(text: string, from?: string, until?: string) {
  const start = from ? text.indexOf(from) : 0;
  if (start < 0) throw new Error('The from text was not found. Copy it exactly from read_source.');
  const end = until ? text.lastIndexOf(until) : text.length;
  if (end < start) throw new Error('The until text was not found. Copy it exactly from read_source.');
  return text.slice(start, until ? end + until.length : end);
}

export async function importText(store: StoryStore, organizer: Organizer, call: ToolCallContext, input: {
  source: string; kind: 'manuscript' | 'document'; title: string; type?: string; folder?: string; from?: string; until?: string;
}) {
  const text = between(await readSource(store, call.chatId, input.source), input.from, input.until);
  if (!text.trim()) throw new Error('There is no text to save.');
  const book = input.kind === 'manuscript';
  const parts = book ? splitManuscript(text, input.title) : [{ title: input.title, body: text.trim() }];
  const before = (await store.index.refresh()).all();
  const known = new Map(before.map((doc) => [doc.body.trim(), doc]));
  const saved = [];
  for (const part of parts) {
    call.signal.throwIfAborted();
    const same = known.get(part.body);
    const doc = same ? { path: same.path, title: same.meta.title } : await create(store, call, {
      title: part.title, type: input.type ?? (!book ? 'note' : part.front ? 'text' : 'scene'), folder: input.folder, text: part.body,
    });
    saved.push({ path: doc.path, title: doc.title, words: countWords(part.body), ...(same && { alreadySaved: true }) });
    const id = same?.meta.id ?? (await readDoc(store.root, doc.path)).meta.id;
    // After every part: a stop halfway leaves the rest unsaved, never the saved ones unread.
    await organizer.queueDocs([id], { chatId: call.chatId, messageId: call.messageId });
  }
  if (book) await dropBlankChapters(store, before.map((doc) => doc.path));
  return { saved: saved.slice(0, 60), total: saved.length, next: 'Saved. The organizer is now reading it in the background and building the sheets.' };
}

/** The empty "Chapter 1" of a new story would otherwise sit in front of the real one. */
async function dropBlankChapters(store: StoryStore, candidates: string[]) {
  await store.ctx.writeStory(async (root) => {
    const paths = [];
    for (const rel of candidates.filter((p) => p.startsWith('Manuscript/'))) {
      const doc = await optional(readDoc(root, rel));
      if (!doc || doc.body.trim() || doc.meta.synopsis || doc.meta.notes) continue;
      await trashNode(root, rel);
      paths.push(rel);
    }
    return { paths, value: undefined };
  });
}

type Sheet = {
  name: string; type: string; about?: string; role?: string; date?: string; relationships?: string[];
  love_interests?: string[]; allies?: string[]; facts?: { fact: string; asOf?: string }[];
};

/** Many sheets in one call. An existing sheet only gains facts and connections; its text is never rewritten. */
export async function buildSheets(store: StoryStore, call: ToolCallContext, sheets: Sheet[]) {
  const results = [];
  for (const { name, type, about, facts = [], love_interests = [], allies = [], relationships = [], ...fields } of sheets) {
    const links: Links = type === 'character' ? { love_interests, allies, relationships } : {};
    call.signal.throwIfAborted();
    const existing = (await store.index.refresh()).all().find((doc) => doc.meta.type === type && doc.meta.title.toLowerCase() === name.toLowerCase());
    try {
      if (existing) {
        if (facts.length) await edit(store, call, { kind: 'facts', path: existing.path, facts, summary: `Added to ${existing.meta.title}` });
        const connected = Object.values(links).some((names) => names.length) && await connectPeople(store, call, existing.path, links);
        results.push({ name, path: existing.path, status: facts.length || connected ? 'updated' : 'already there' });
        continue;
      }
      const list = facts.map((f) => `- (canon${f.asOf ? `, as of ${f.asOf}` : ''}) ${f.fact}`).join('\n');
      const text = [about?.trim(), list && `## Story facts\n\n${list}`].filter(Boolean).join('\n\n');
      const made = await create(store, call, { title: name, type, text, fields: { ...fields, ...links } });
      results.push({ name, path: made.path, status: 'created' });
    } catch (error) {
      call.signal.throwIfAborted();
      // One bad sheet must not lose the other eleven.
      results.push({ name, status: 'not saved', reason: (error as Error).message });
    }
  }
  return results;
}
