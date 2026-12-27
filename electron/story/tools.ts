import { z } from 'zod';
import { adventureMap } from '../../core/adventure';
import type { BrainTool, ToolCallContext } from '../../core/contract';
import { DOC_TYPES } from '../../core/doctypes';
import { section } from '../../core/story';
import { connect, create, edit, setPicture } from './changes';
import { buildSheets, importText, readSource } from './importer';
import type { Organizer, Origin } from './organizer';
import type { StoryStore } from './storage';

function tool<T extends z.ZodRawShape>(name: string, description: string, shape: T,
  invoke: (input: z.output<z.ZodObject<T>>, call: ToolCallContext) => Promise<unknown>): BrainTool {
  const schema = z.strictObject(shape);
  return {
    name, description, inputSchema: z.toJSONSchema(schema, { target: 'draft-7' }),
    async call(args, call) {
      const parsed = schema.safeParse(args);
      if (!parsed.success) return { text: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '), isError: true };
      return { text: JSON.stringify(await invoke(parsed.data, call)) };
    },
  };
}

const oneLine = z.string().trim().min(1).max(240).regex(/^[^\r\n]+$/);
const path = z.string().min(1).max(1024).describe('Exact project-relative path from a story tool');
const offset = z.number().int().nonnegative().optional();
const folder = z.string().max(512).optional();
const summary = oneLine.describe('Short plain description for the writer, e.g. Added why Ted left home');
const prose = z.string().max(500000);

const source = z.string().min(1).max(1024).describe('The source given with the attachment or message, copied exactly');
const quote = z.string().min(1).max(2000).optional();

// Two agents, two sets of hands. The writer never files, and the organizer never touches the book.
const SHEETS = ['character', 'location', 'faction', 'item', 'lore', 'event'] as const;

function readingTools(store: StoryStore): BrainTool[] {
  const index = store.index;
  return [
    tool('story_outline', 'Browse documents in book order with synopses or openings. Narrow by folder, or page 40 documents at a time.',
      { folder, offset }, async p => (await index.refresh()).outline(p.folder, p.offset)),
    tool('search_story', 'Check continuity across the entire story, even early chapters. Give distinctive words that occur near one another. Exact phrases rank first. Returns Markdown offsets. Page by 8.',
      { query: oneLine, folder, offset }, async p => (await index.refresh()).search(p.query, p.folder, 8, p.offset)),
    tool('read_document', 'Read exact Markdown before quoting or editing. Optionally select a heading by name (without #). Offset is an absolute character position, not a line number. Continue with nextOffset.',
      { path, heading: oneLine.optional(), offset, length: z.number().int().min(1).max(16000).optional() }, async p => {
        const doc = (await index.refresh()).get(p.path);
        const range = p.heading ? section(doc.body, p.heading) : { start: 0, end: doc.body.length };
        if (!range) throw new Error('Heading not found. Read the document without a heading.');
        const start = Math.max(range.start, p.offset ?? 0);
        const end = Math.min(start + (p.length ?? 5000), range.end);
        return { path: doc.path, meta: doc.meta, offset: start, text: doc.body.slice(start, end), nextOffset: end < range.end ? end : undefined };
      }),
    tool('lookup_sheet', 'Look up a person or place by name or sheet path. Returns the sheet, story facts, linked documents and scenes mentioning them. Page links and scenes by 40. Read the sheet for longer entries.',
      { name: oneLine, offset }, async p => (await index.refresh()).lookup(p.name, p.offset)),
    tool('search_chats', 'Find an exact phrase in past messages, including archived chats and messages before compaction. Page by 12. Use read_messages for context.',
      { query: oneLine, offset }, p => store.search(p.query, p.offset, 12)),
    tool('read_messages', 'Recover original messages around a search hit. Set radius 0 and pass nextOffset to read more of a long hit.',
      { chatId: oneLine, messageId: oneLine, radius: z.number().int().min(0).max(6).optional(), offset }, async p => {
        const log = await store.log(p.chatId);
        const at = log.positions.get(p.messageId);
        if (at === undefined) throw new Error('Message not found. Search chats again.');
        const r = p.radius ?? 2;
        return log.messages.slice(Math.max(0, at - r), at + r + 1).map(m => {
          const start = m.id === p.messageId ? p.offset ?? 0 : 0;
          const end = start + (r === 0 ? 12000 : 1800);
          return { ...m, text: m.text.slice(start, end), nextOffset: end < m.text.length ? end : undefined };
        });
      }),
    tool('adventure_map', 'For an adventure book, where the reader chooses: every page with its choices and where they lead, how many choices it is from the start, endings, and what is unfinished. Page 60 at a time.',
      { offset }, async p => {
        const { pages, problems, endings } = adventureMap((await index.refresh()).all());
        const paths = new Map(pages.map(page => [page.id, page.path]));
        const from = p.offset ?? 0;
        return { totalPages: pages.length, endings, start: pages[0]?.path,
          pages: pages.slice(from, from + 60).map(page => ({ path: page.path, title: page.title, stepsFromStart: page.steps ?? 'no path leads here',
            ...(page.ending && { ending: true }), choices: page.choices.map(c => ({ text: c.text, to: c.to ? paths.get(c.to) : 'no page yet' })) })),
          unfinished: problems.slice(0, 60).map(({ path, text }) => ({ path, text })), totalUnfinished: problems.length,
          nextOffset: from + 60 < pages.length ? from + 60 : undefined };
      }),
    tool('read_source', 'Read a long attachment or pasted message. Page with nextOffset. The beginning is enough to tell what it is.',
      { source, offset, length: z.number().int().min(1).max(24000).optional() }, async (p, call) => {
        const text = await readSource(store, call.chatId, p.source);
        const start = p.offset ?? 0, end = Math.min(text.length, start + (p.length ?? 6000));
        return { text: text.slice(start, end), totalCharacters: text.length, nextOffset: end < text.length ? end : undefined };
      }),
  ];
}

const importTool = (store: StoryStore, organizer: Organizer) =>
  tool('import_text', 'Save a long attachment or pasted message into the story word for word, without retyping it. kind manuscript puts it in the book and splits it into chapters by itself. kind document saves it as one page of the given type (note by default, folder Research for reference material). Use from and until, exact quotes, to leave out a greeting or anything that is not part of the text. Title is used when there are no chapter headings.',
    { source, kind: z.enum(['manuscript', 'document']), title: oneLine, type: z.enum(DOC_TYPES.map(d => d.id)).optional(), folder, from: quote, until: quote },
    (p, call) => importText(store, organizer, call, p));

/** For Chad, who talks with the writer and writes the book. */
export function writerTools(store: StoryStore, organizer: Organizer): BrainTool[] {
  return [...readingTools(store), importTool(store, organizer),
    tool('ask_organizer', 'Give the organizer a specific filing job: build or fix sheets, sort out duplicates, or read the book again. You do not need this for ordinary facts and new writing, which it picks up by itself. Set reread to have it go through the whole book, or paths for certain pages.',
      { request: z.string().trim().min(1).max(2000), reread: z.boolean().optional(), paths: z.array(path).max(500).optional() }, async (p, call) => {
        const origin = { chatId: call.chatId, messageId: call.messageId };
        const docs = (await store.index.refresh()).all().filter(d => p.paths ? p.paths.includes(d.path) : p.reread && d.path.startsWith('Manuscript/') && d.body.trim());
        await organizer.ask(p.request, origin);
        if (docs.length) await organizer.queueDocs(docs.map(d => d.meta.id), origin, true);
        return { accepted: true, pagesToRead: docs.length };
      }),
    tool('create_document', 'Create a page of writing or planning after checking the outline: scene for a chapter, arc or beat for structure, note for ideas. Supply text for the body. People, places and other sheets are the organizer’s job.',
      { title: oneLine, type: z.enum(DOC_TYPES.map(d => d.id).filter(id => !SHEETS.includes(id as never)) as [string, ...string[]]), folder, text: prose.optional(), synopsis: oneLine.optional() },
      (p, call) => create(store, call, p)),
    tool('set_choices', 'For an adventure book: set what the reader can choose at the bottom of a page, and where each choice leads. Replaces all choices on that page, so include the ones to keep. to is the path of an existing page: create the pages first, then connect them all in one call. Leave to out only when that page is not written yet. Set ending on a page where the story ends, with no choices.',
      { pages: z.array(z.strictObject({ path, ending: z.boolean().optional(),
        choices: z.array(z.strictObject({ text: oneLine.describe('What the reader decides, e.g. Follow the light'), to: path.optional() })).max(12) })).min(1).max(40) },
      (p, call) => connect(store, call, p.pages)),
    tool('set_picture', 'Show a picture at the top of a person’s, place’s or object’s sheet. image is a file already in the story, starting with assets/: a picture the writer attached or one saved from fal. The sheet must exist; the organizer makes sheets.',
      { path, image: z.string().min(1).max(1024) }, (p, call) => setPicture(store, call, p)),
    tool('write_prose', 'Append prose as a new paragraph, or write an empty document. Replacing a whole nonempty document requires its exact current Markdown as expected and the writer’s permission. Prefer replace_passage for local edits.',
      { path, mode: z.enum(['append', 'replace']), text: prose.min(1), expected: prose.optional(), summary },
      (p, call) => edit(store, call, { kind: 'write', ...p })),
    tool('replace_passage', 'Replace exactly one unambiguous Markdown passage. Copy oldText from read_document including enough context to be unique. Use an empty newText only for a requested deletion.',
      { path, oldText: prose.min(1), newText: prose, summary }, (p, call) => edit(store, call, { kind: 'replace', ...p })),
  ];
}

/** For the organizer, which files what was said and written. */
export function organizerTools(store: StoryStore, organizer: Organizer, use: (origin: Origin) => void): BrainTool[] {
  return [...readingTools(store), importTool(store, organizer),
    tool('next_part', 'Get the next thing to file: a page of the book or a piece of the conversation. When everything in it is filed, call again with filed: true, plus a one or two sentence synopsis when endOfDocument was true. Continue until finished.',
      { filed: z.boolean().optional(), synopsis: z.string().trim().min(1).max(600).optional() }, p => organizer.nextPart(p, use)),
    tool('build_sheets', 'Create or add to up to 12 sheets at once. Types: character, location, faction, item, lore, event, note. about is Markdown for a new sheet: for people cover who they are, appearance, voice with a short quoted line, wants and fears. An existing sheet with the same name and type only gains the facts and connections. Only for what the writer stated or the book says.',
      { sheets: z.array(z.strictObject({
        name: oneLine, type: z.enum([...SHEETS, 'note']), about: z.string().max(12000).optional(),
        role: oneLine.optional().describe('Characters: their part in the story'), date: oneLine.optional().describe('Events: when it happens in the story'),
        love_interests: z.array(oneLine).max(30).optional().describe('Characters: names of those they love or are romantically involved with'),
        allies: z.array(oneLine).max(30).optional().describe('Characters: names of people or groups on their side. One of the two sheets is enough'),
        relationships: z.array(oneLine).max(30).optional().describe('Characters: other ties, as "Name: relationship"'),
        facts: z.array(z.strictObject({ fact: oneLine.max(500), asOf: oneLine.optional().describe('Chapter where it becomes true or known') })).max(30).optional(),
      })).min(1).max(12) }, (p, call) => buildSheets(store, call, p.sheets)),
    tool('file_fact', 'File one fact on an existing sheet, mainly for ideas. canon only for what the writer has stated or approved, or the book says; idea for something Chad suggested or you inferred. Set asOf to the chapter when it becomes true.',
      { path, fact: z.string().trim().min(1).max(2000).regex(/^[^\r\n]+$/), asOf: oneLine.optional(), certainty: z.enum(['canon', 'idea']), summary },
      (p, call) => edit(store, call, { kind: 'fact', ...p })),
    tool('correct_sheet', 'Replace one exact passage on a sheet that is wrong or out of date. Copy oldText from read_document. Pages of the book cannot be changed.',
      { path, oldText: prose.min(1), newText: prose, summary }, async (p, call) => {
        if (p.path.startsWith('Manuscript/')) throw new Error('Only Chad and the writer change the book.');
        return edit(store, call, { kind: 'replace', ...p });
      }),
  ];
}
