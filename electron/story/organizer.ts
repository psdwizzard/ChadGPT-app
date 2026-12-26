// The second agent. Chad talks and writes; the organizer reads what was said and written, in the
// background, and files it on the right sheets. Its list of work is on disk, so a stop, a crash
// or a usage limit only delays it.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWrite, readDoc, saveDoc } from '../../core/project';
import type { BrainTurn, ChatMessage, FilingStatus, StoryChange, ToolCallContext } from '../../core/contract';
import type { Doc } from '../../core/types';
import { organizerInstructions } from './memory';
import type { StoryServer } from './server';
import { messageFor, optional, projectPath, type StoryStore } from './storage';
import { organizerTools } from './tools';
import type { Dependencies } from './turn';

const PIECE = 24_000;
/** Which reply the resulting cards belong to. */
export type Origin = { chatId: string; messageId: string };
type Job = Origin & (
  | { kind: 'doc'; id: string; done: number; served: number; again?: boolean }
  | { kind: 'chat'; served: boolean; note?: string }
);
type State = { jobs: Job[]; /** Book pages as last read, to notice new writing. */ filed?: Record<string, { hash: string; length: number }> };

const fingerprint = (doc: Doc) => ({ hash: createHash('sha256').update(doc.body).digest('hex'), length: doc.body.length });
const inBook = (doc: Doc) => doc.path.startsWith('Manuscript/') && doc.body.trim() !== '';

export function mergeChanges(first: StoryChange[], more: StoryChange[]) {
  const ids = new Set(first.map((c) => c.id));
  return [...first, ...more.filter((c) => !ids.has(c.id))];
}

export class Organizer {
  private state?: State;
  private saving: Promise<unknown> = Promise.resolve();
  private running?: Promise<void>;
  private controller?: AbortController;
  private closed = false;
  private status: FilingStatus = { active: false, label: '', left: 0 };

  constructor(private store: StoryStore, private server: StoryServer, private deps: Dependencies) {}

  // ---- the list of work

  private async file() {
    return projectPath(this.store.root, '.gitscribe/cache/organizer.json');
  }

  private async load() {
    if (this.state) return this.state;
    const raw = await optional(fs.readFile(await this.file(), 'utf8'));
    return this.state ??= raw ? JSON.parse(raw) as State : { jobs: [] };
  }

  private async update(change: (state: State) => void) {
    const state = await this.load();
    change(state);
    const save = this.saving.then(async () => {
      const file = await this.file();
      await fs.mkdir(path.dirname(file), { recursive: true });
      await atomicWrite(file, JSON.stringify(state));
    });
    this.saving = save.catch(() => undefined);
    await save;
    this.publish({ left: state.jobs.length });
  }

  private publish(patch: Partial<FilingStatus>) {
    this.status = { ...this.status, ...patch };
    this.store.ctx.emit({ type: 'filing', status: this.status });
  }

  async filingStatus() {
    return { ...this.status, left: (await this.load()).jobs.length };
  }

  /** Remember the book as it is before a turn, so what the turn adds stands out. */
  async baseline() {
    const state = await this.load();
    if (state.filed) return;
    const docs = (await this.store.index.refresh()).all().filter(inBook);
    await this.update((s) => { s.filed = Object.fromEntries(docs.map((doc) => [doc.meta.id, fingerprint(doc)])); });
  }

  async queueDocs(ids: string[], origin: Origin, again = false) {
    await this.update(({ jobs }) => {
      for (const id of ids) {
        const waiting = jobs.find((job) => job.kind === 'doc' && job.id === id);
        if (!waiting) jobs.push({ kind: 'doc', id, done: 0, served: 0, again, ...origin });
        else if (waiting.kind === 'doc' && again) waiting.done = waiting.served = 0;
      }
    });
    this.kick();
  }

  async ask(note: string, origin: Origin) {
    await this.update(({ jobs }) => { jobs.push({ kind: 'chat', served: false, note, ...origin }); });
    this.kick();
  }

  /** After every turn: the conversation itself, and any page that turn or the writer changed. */
  async afterTurn(user: ChatMessage, reply: ChatMessage, chatId: string) {
    const origin = { chatId, messageId: reply.id };
    const touched = new Set(reply.changes?.map((c) => c.path));
    const { filed = {}, jobs } = await this.load();
    const queued = new Set(jobs.flatMap((job) => job.kind === 'doc' ? [job.id] : []));
    const written = (await this.store.index.refresh()).all().filter((doc) => {
      if (!inBook(doc) || queued.has(doc.meta.id)) return false;
      const now = fingerprint(doc), last = filed[doc.meta.id];
      // A fixed typo is not worth a reading. New writing is.
      return !last || (now.hash !== last.hash && (touched.has(doc.path) || Math.abs(now.length - last.length) >= 300));
    });
    if (written.length) await this.queueDocs(written.map((doc) => doc.meta.id), origin, true);
    // "Thanks!" has nothing to file.
    if (user.text.trim().length >= 20 || user.attachments?.length || user.passage) {
      await this.update((s) => {
        const asked = s.jobs.find((job) => job.kind === 'chat' && job.messageId === reply.id);
        if (!asked) s.jobs.push({ kind: 'chat', served: false, ...origin });
      });
      this.kick();
    }
  }

  // ---- working through it

  kick() {
    if (this.closed || this.running || !this.state?.jobs.length) return;
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.running = this.work(signal).then(() => this.publish({ active: false, label: '', error: undefined }), (error) => {
      this.publish({ active: false, label: '', error: signal.aborted ? undefined : messageFor(error) });
      return 'stopped';
    }).then((stopped) => {
      this.running = undefined;
      // Work that arrived while the last run was finishing.
      if (!stopped) this.kick();
    });
  }

  async resume() {
    await this.load();
    this.kick();
    return this.filingStatus();
  }

  async stop() {
    this.controller?.abort();
    await this.running;
    return this.filingStatus();
  }

  async close() {
    this.closed = true;
    await this.stop();
    await this.saving;
  }

  /** Falls with every bit of progress. Each job counts as one more, so an empty page still counts. */
  private async remaining() {
    const docs = new Map((await this.store.index.refresh()).all().map((doc) => [doc.meta.id, doc]));
    return (await this.load()).jobs.reduce((n, job) => n + 1 + (job.kind === 'doc' ? Math.max(0, (docs.get(job.id)?.body.length ?? 0) - job.done) : 0), 0);
  }

  private async work(signal: AbortSignal) {
    const { store, server, deps } = this;
    this.publish({ active: true, label: 'Getting started', error: undefined });
    let threadId: string | null = null, stalled = 0;
    const waiting: { origin: Origin; change: StoryChange }[] = [];
    let flushing = Promise.resolve();
    let current: Origin = { chatId: '', messageId: '' };
    const flush = () => store.write(async () => {
      const byMessage = Map.groupBy(waiting.splice(0), (w) => `${w.origin.chatId}/${w.origin.messageId}`);
      for (const group of byMessage.values()) {
        const { chatId, messageId } = group[0].origin;
        const log = await store.log(chatId);
        const at = log.positions.get(messageId);
        if (at === undefined) continue;
        const message = log.messages[at];
        await store.append(chatId, { ...message, changes: mergeChanges(message.changes ?? [], group.map((w) => w.change)) });
      }
    });
    const call: ToolCallContext = {
      get chatId() { return current.chatId; },
      get messageId() { return current.messageId; },
      signal,
      addChange: (change) => {
        waiting.push({ origin: current, change });
        store.ctx.emit({ type: 'chat-change', ...current, change });
        // Called inside the story lock, so queue the save. Many cards share one.
        if (waiting.length === 1) flushing = flushing.then(flush).catch(() => undefined);
      },
    };
    try {
      for (let left = await this.remaining(); left > 0;) {
        signal.throwIfAborted();
        current = this.state!.jobs[0];
        const { brain, model, effort } = await this.model(current.chatId);
        const instructions = `${organizerInstructions}\nStory brief (partial):\n${(await store.index.refresh()).brief()}`;
        const grant = await server.grant(call, organizerTools(store, this, (origin) => { current = origin; }), [], () => store.ctx.root() === store.root);
        let full = false;
        try {
          const turn: BrainTurn = { brain, model, effort, threadId, instructions, images: [], mcp: grant.mcp, signal,
            prompt: threadId ? 'There is more to file. Go on with next_part until it says finished.' : 'Call next_part and file what it gives you, until it says finished.' };
          for await (const event of deps.runner.run(turn)) {
            signal.throwIfAborted();
            if (event.type === 'thread') threadId = event.threadId;
            else if (event.type === 'activity' && event.status === 'running' && !/^Reading/.test(event.label)) this.publish({ label: event.label });
            else if (event.type === 'usage' && event.contextTokens >= (event.contextWindow || 100_000) * 0.7) full = true;
            else if (event.type === 'compacted') full = true;
            else if (event.type === 'thread-lost') full = true;
            else if (event.type === 'error') throw new Error(event.message);
          }
        } finally { await grant.revoke(); }
        // Everything it needs is in the story, so a fresh start costs nothing.
        if (full) threadId = null;
        const now = await this.remaining();
        stalled = now < left ? 0 : stalled + 1;
        if (stalled >= 2) throw new Error('The organizer got stuck. Nothing is lost. Try again in a moment.');
        left = now;
      }
    } finally {
      await flushing;
    }
  }

  private async model(chatId: string) {
    const prefs = this.store.ctx.prefs.get();
    if (prefs.organizer) return prefs.organizer;
    // The same agent the writer is talking to, unless the settings say otherwise.
    return this.store.info(chatId).catch(() => prefs);
  }

  // ---- the next_part tool

  async nextPart(input: { filed?: boolean; synopsis?: string }, use: (origin: Origin) => void) {
    const { store } = this;
    const docs = new Map((await store.index.refresh()).all().map((doc) => [doc.meta.id, doc]));
    const state = await this.load();
    const first = state.jobs[0];
    if (input.filed && first?.kind === 'chat' && first.served) {
      await this.update((s) => { s.jobs = s.jobs.filter((job) => job.kind !== 'chat' || !job.served); });
    } else if (input.filed && first?.kind === 'doc' && first.served) {
      const doc = docs.get(first.id);
      await this.update((s) => {
        first.done = first.served;
        if (doc && first.done < doc.body.length) return;
        s.jobs.shift();
        if (doc) (s.filed ??= {})[doc.meta.id] = fingerprint(doc);
      });
      if (doc && input.synopsis && first.done >= doc.body.length && (first.again || !doc.meta.synopsis)) {
        const { synopsis } = input;
        await store.ctx.writeStory(async (root) => {
          const fresh = await readDoc(root, doc.path);
          await saveDoc(root, { ...fresh, meta: { ...fresh.meta, synopsis } });
          return { paths: [doc.path], value: undefined };
        });
      }
    }
    if (state.jobs.some((job) => job.kind === 'doc' && !docs.has(job.id))) {
      await this.update((s) => { s.jobs = s.jobs.filter((job) => job.kind === 'chat' || docs.has(job.id)); });
    }
    const job = state.jobs[0];
    if (!job) return { finished: true };
    if (job.kind === 'chat') return this.serveChat(job, use);
    use(job);
    return this.servePage(job, docs.get(job.id)!);
  }

  private async servePage(job: Extract<Job, { kind: 'doc' }>, doc: Doc) {
    let end = Math.min(doc.body.length, job.done + PIECE);
    if (end < doc.body.length) {
      const paragraph = doc.body.lastIndexOf('\n\n', end);
      if (paragraph > job.done + PIECE / 2) end = paragraph;
    }
    await this.update(() => { job.served = end; });
    this.publish({ label: `Reading ${doc.meta.title}` });
    return { kind: 'page', path: doc.path, title: doc.meta.title, type: doc.meta.type, text: doc.body.slice(job.done, end), endOfDocument: end === doc.body.length,
      ...(job.again && { readBefore: 'This page may have been read before. File only what is new, and correct sheets it now contradicts.' }),
      next: 'File it, then call next_part with filed: true.' };
  }

  private async serveChat(job: Extract<Job, { kind: 'chat' }>, use: (origin: Origin) => void) {
    // Several short exchanges in the same chat are read together.
    const { jobs } = await this.load();
    const batch: Extract<Job, { kind: 'chat' }>[] = [];
    for (const next of jobs) {
      if (next.kind !== 'chat' || next.chatId !== job.chatId || batch.length === 6) break;
      batch.push(next);
    }
    use(batch.at(-1)!); // cards go on the newest of these replies, where the writer is looking
    await this.update(() => { for (const next of batch) next.served = true; });
    this.publish({ label: 'Reading your chat' });
    const log = await this.store.log(job.chatId).catch(() => undefined);
    const exchanges = batch.map((item) => {
      const at = log?.positions.get(item.messageId) ?? -1;
      const reply = log?.messages[at], user = log?.messages[at - 1];
      const long = (user?.text.length ?? 0) > 8000;
      return { request: item.note, chapterOpen: user?.passage?.title, writer: long ? user!.text.slice(0, 3000) : user?.text,
        ...(long && { source: `message:${user!.id}`, note: 'Only the beginning is shown. Read the rest with read_source.' }),
        highlighted: user?.passage?.text.slice(0, 2000),
        attachments: user?.attachments?.filter((a) => !a.mime.startsWith('image/')).map((a) => ({ name: a.name, source: a.path })),
        chad: reply?.text.slice(0, 5000) };
    });
    return { kind: 'chat', exchanges, next: 'File it, then call next_part with filed: true. Often there is nothing new, which is fine.' };
  }
}
