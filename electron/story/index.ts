import fs from 'node:fs/promises';
import path from 'node:path';
import type { ChatInfo, ChatMessage, Module, ModuleContext, StoryApi } from '../../core/contract';
import mammoth from 'mammoth';
import { newId, slugify } from '../../core/doc';
import { wordHtmlToMarkdown } from '../../core/story/import';
import { cardAction } from './changes';
import { Organizer } from './organizer';
import { StoryServer } from './server';
import { attachmentPath, messageFor, projectPath, StoryStore } from './storage';
import { runTurn, type Dependencies } from './turn';

/** Text files come in many encodings, above all from Windows. The story keeps UTF-8. */
function decode(data: Uint8Array) {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { return new TextDecoder('windows-1252').decode(data); }
}

export function createStoryModule(ctx: ModuleContext, deps: Dependencies): Module<StoryApi> {
  const server = new StoryServer();
  const active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  /** Every book opened since the app started. Chad and the organizer keep working in the ones left behind. */
  const books = new Map<string, { store: StoryStore; organizer: Organizer }>();
  let closed = false;

  function book(root = ctx.root()) {
    if (!root || closed) throw new Error('Open a story first.');
    let found = books.get(root);
    if (!found) {
      // Bound to this book, whichever one is open later.
      const store = new StoryStore({ ...ctx, root: () => root, writeStory: fn => ctx.writeStory(fn, root), emit: event => ctx.emit({ ...event, root }) }, root);
      found = { store, organizer: new Organizer(store, server, deps) };
      books.set(root, found);
    }
    return found;
  }
  const story = () => book().store;

  const api: StoryApi = {
    async listChats() {
      if (!ctx.root()) return [];
      // Opening a story picks up any filing that was cut short.
      void book().organizer.resume().catch(() => undefined);
      return story().list();
    },
    async filingStatus() { return ctx.root() ? book().organizer.filingStatus() : { active: false, label: '', left: 0 }; },
    async stopFiling() { return book().organizer.stop(); },
    async resumeFiling() { return book().organizer.resume(); },
    async createChat(title) {
      const store = story();
      const { brain, model, effort } = ctx.prefs.get();
      const now = Date.now();
      return store.write(() => store.saveInfo({ id: newId(), title: title?.trim() || 'New chat', brain, model, effort, createdAt: now, updatedAt: now }));
    },
    async updateChat(id, patch) {
      const store = story();
      return store.write(async () => {
        const chat = await store.info(id);
        if (patch.title !== undefined) chat.title = patch.title.trim() || 'New chat';
        if (patch.archived !== undefined) chat.archived = patch.archived;
        if (patch.brain && chat.brain !== patch.brain) {
          chat.brain = patch.brain;
          delete chat.model;
          delete chat.effort;
        }
        if ('model' in patch) chat.model = patch.model;
        if ('effort' in patch) chat.effort = patch.effort;
        chat.updatedAt = Date.now();
        return store.saveInfo(chat);
      });
    },
    async readChat(id) {
      const store = story();
      await store.info(id);
      const log = await store.log(id);
      return log.messages.map(m => m.status === 'streaming' && (!active.has(id) || m !== log.messages.at(-1)) ? { ...m, status: 'stopped' } : m);
    },
    async sendMessage(input) {
      const { store, organizer } = book();
      const id = input.chatId;
      if (!input.text.trim() && !input.attachments?.length && !input.passage) throw new Error('Write a message first.');
      if (active.has(id)) throw new Error('Wait for Chad or stop the current reply.');
      const controller = new AbortController();
      const { promise: done, resolve: finish } = Promise.withResolvers<void>();
      active.set(id, { controller, done });
      const cleanup = () => { active.delete(id); finish(); };
      try {
        const { chat, user, assistant } = await store.write(async () => {
          const chat: ChatInfo = await store.info(id);
          for (const a of input.attachments ?? []) await attachmentPath(store.root, a);
          const log = await store.log(id);
          const now = Math.max(Date.now(), (log.messages.at(-1)?.createdAt ?? 0) + 1);
          const user: ChatMessage = { id: newId(), role: 'user', text: input.text, createdAt: now, status: 'done',
            passage: input.passage, attachments: input.attachments };
          const assistant: ChatMessage = { id: newId(), role: 'assistant', text: '', createdAt: now + 1, status: 'streaming' };
          if (!log.messages.length && chat.title === 'New chat') chat.title = input.text.trim().replace(/\s+/g, ' ').slice(0, 60) || input.attachments?.[0]?.name.replace(/\.\w+$/, '') || chat.title;
          chat.updatedAt = now;
          await store.saveInfo(chat);
          await store.append(id, user, assistant);
          return { chat, user, assistant };
        });
        void organizer.baseline().then(() => runTurn(store, server, organizer, deps, chat, user, assistant, controller.signal)).then(async message => {
          // Listed before the reply counts as finished, so closing the app now can't lose it. A
          // failed reply will be sent again; filing it would only hit the same problem.
          if (message.status !== 'error') await organizer.afterTurn(user, message, id).catch(error => console.error('[chadgpt] organizer', error));
          cleanup();
          store.ctx.emit({ type: 'chat-done', chatId: id, message });
        }, error => {
          cleanup();
          store.ctx.emit({ type: 'chat-done', chatId: id, message: { ...assistant, status: 'error', error: messageFor(error) } });
        });
        return { user, assistant };
      } catch (error) {
        cleanup();
        throw error;
      }
    },
    async stopTurn(id) {
      const running = active.get(id);
      running?.controller.abort();
      await running?.done;
    },
    async searchChats(query) { return ctx.root() ? story().search(query) : []; },
    async attachFile(data, name, mime, root) {
      const { store } = book(root);
      if (!data.byteLength) throw new Error('The file is empty.');
      if (data.byteLength > 95 * 1024 * 1024) throw new Error('Choose a file smaller than 95 MB.');
      let ext = path.extname(name).toLowerCase();
      if (/^\.(pdf|doc|rtf|pages|odt)$/.test(ext)) throw new Error('Save that file as a Word document (.docx) or plain text first, then add it.');
      if (!/^(png|jpe?g|webp|gif|avif|bmp|txt|md|csv|json|docx)$/i.test(ext.slice(1))) throw new Error('Choose an image, a Word document or a text file.');
      if (ext === '.docx') {
        const { value } = await mammoth.convertToHtml({ buffer: Buffer.from(data) })
          .catch(() => { throw new Error('That Word document couldn’t be opened. Save a new copy and try again.'); });
        data = new TextEncoder().encode(wordHtmlToMarkdown(value));
        if (!data.byteLength) throw new Error('That Word document has no text in it.');
        ext = '.md';
        mime = 'text/markdown';
      } else if (/\.(txt|md|csv|json)$/.test(ext)) {
        if (data.byteLength > 20 * 1024 * 1024) throw new Error('Choose a text file smaller than 20 MB.');
        data = new TextEncoder().encode(decode(data));
        mime = ext === '.md' ? 'text/markdown' : 'text/plain';
      } else if (!mime.startsWith('image/')) mime = 'image/' + (ext === '.jpg' ? 'jpeg' : ext.slice(1));
      const rel = `assets/${slugify(path.basename(name, path.extname(name)))}-${newId()}${ext}`;
      return store.ctx.writeStory(async root => {
        const file = await projectPath(root, rel);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, data, { flag: 'wx' });
        return { paths: [rel], value: { name, path: rel, mime } };
      });
    },
    async undoChange(chatId, messageId, id) { return cardAction(story(), chatId, messageId, id, false); },
    async acceptIdea(chatId, messageId, id) { return cardAction(story(), chatId, messageId, id, true); },
  };

  return { api, async dispose() {
    closed = true;
    for (const t of active.values()) t.controller.abort();
    await Promise.all([...active.values()].map(t => t.done));
    await Promise.all([...books.values()].map(({ organizer }) => organizer.close()));
    await server.close();
  } };
}
