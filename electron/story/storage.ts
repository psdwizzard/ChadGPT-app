import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWrite } from '../../core/project';
import { messagesFromLog } from '../../core/story/history';
import { StoryIndex } from '../../core/story';
import type { Attachment, ChatHit, ChatInfo, ChatMessage, ModuleContext } from '../../core/contract';

export function messageFor(error: unknown) {
  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'Stopped.';
    switch ((error as NodeJS.ErrnoException).code) {
      case 'ENOENT': return 'The file has moved or is missing. Check the story and try again.';
      case 'ENOSPC': return 'There is no room left to save. Free some space and try again.';
      case 'EPERM': case 'EACCES': return 'Chad cannot open that file. Check the folder permissions.';
      case undefined: return error.message;
    }
  }
  return 'Could not open or save the story. Please try again.';
}

export async function optional<T>(op: Promise<T>) {
  try { return await op; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** Do not follow a symlink/junction from a synced project to the machine outside it. */
export async function projectPath(root: string, rel: string) {
  let file = root;
  for (const part of rel.split('/')) {
    if (!part || /[\\:*?"<>|\x00-\x1f]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)) throw new Error('Invalid story path.');
    file = path.join(file, part);
    const stat = await optional(fs.lstat(file));
    if (stat?.isSymbolicLink()) throw new Error('Links outside the story are not allowed.');
  }
  return file;
}

export function chatPath(id: string, file: string) {
  if (!/^[a-z0-9_-]+$/i.test(id)) throw new Error('Choose a chat in this story.');
  return `.gitscribe/chats/${id}/${file}`;
}

export async function attachmentPath(root: string, a: Attachment) {
  if (!a.path.startsWith('assets/')) throw new Error('Choose a file in this story.');
  const file = await projectPath(root, a.path);
  if (!(await fs.lstat(file)).isFile()) throw new Error('The attachment is missing.');
  return file;
}

type Log = {
  stamp: string; messages: ChatMessage[]; hashes: string[]; positions: Map<string, number>;
  /** The file ends in half a line from a crash, so the next message must start on a new one. */
  torn: boolean;
};

function apply(log: Log, changes: ChatMessage[]) {
  let start = log.messages.length;
  for (const m of changes) {
    const i = log.positions.get(m.id) ?? log.messages.length;
    log.positions.set(m.id, i);
    log.messages[i] = m;
    start = Math.min(start, i);
  }
  // A message that arrived by sync invalidates a provider thread even when the last id is unchanged.
  // Cards don't count: the organizer adds them between turns, and Chad is told about them.
  for (let i = start; i < log.messages.length; i++) {
    log.hashes[i] = createHash('sha256').update(log.hashes[i - 1] ?? '').update(JSON.stringify({ ...log.messages[i], changes: undefined })).digest('hex');
  }
}

async function stamp(file: string) {
  const stat = await optional(fs.stat(file, { bigint: true }));
  return stat ? `${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}` : '';
}

export class StoryStore {
  readonly index: StoryIndex;
  private logs = new Map<string, Log>();
  private text = new WeakMap<ChatMessage, string>();

  constructor(readonly ctx: ModuleContext, readonly root: string) {
    this.index = new StoryIndex(root);
  }

  write<T>(fn: () => Promise<T>) {
    return this.ctx.writeStory(async root => {
      if (root !== this.root) throw new Error('Reopen the story to save this chat.');
      return { paths: [], value: await fn() };
    });
  }

  async info(id: string) {
    const file = await projectPath(this.root, chatPath(id, 'chat.json'));
    const raw = await optional(fs.readFile(file, 'utf8'));
    if (!raw) throw new Error('That chat could not be found.');
    const chat: ChatInfo = JSON.parse(raw);
    if (chat.id !== id) throw new Error('This chat has the wrong name. Check the backup.');
    return chat;
  }

  async saveInfo(chat: ChatInfo) {
    const file = await projectPath(this.root, chatPath(chat.id, 'chat.json'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await atomicWrite(file, JSON.stringify(chat, null, 2) + '\n');
    this.ctx.emit({ type: 'chat-updated', chat });
    return chat;
  }

  async list() {
    const dir = await projectPath(this.root, '.gitscribe/chats');
    const entries = await optional(fs.readdir(dir, { withFileTypes: true })) ?? [];
    const chats = await Promise.all(entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => this.info(e.name)));
    return chats.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async log(id: string): Promise<Log> {
    const file = await projectPath(this.root, chatPath(id, 'messages.jsonl'));
    const version = await stamp(file);
    const cached = this.logs.get(id);
    if (cached?.stamp === version) return cached;
    const raw = version ? await fs.readFile(file, 'utf8') : '';
    const log: Log = { stamp: version, messages: [], hashes: [], positions: new Map(), torn: raw !== '' && !raw.endsWith('\n') };
    apply(log, messagesFromLog(raw));
    this.logs.set(id, log);
    return log;
  }

  async append(id: string, ...messages: ChatMessage[]) {
    const file = await projectPath(this.root, chatPath(id, 'messages.jsonl'));
    const log = await this.log(id);
    const rows = messages.map(m => JSON.stringify(m) + '\n').join('');
    await fs.appendFile(file, (log.torn ? '\n' : '') + rows);
    log.torn = false;
    apply(log, messages);
    // Each card the organizer adds writes its whole reply again, and every backup carries this file.
    // Once the old copies outweigh the chat itself, keep only the latest of each message.
    const { size } = await fs.stat(file);
    if (size > 64_000) {
      const latest = log.messages.map(m => JSON.stringify(m) + '\n').join('');
      if (size > Buffer.byteLength(latest) * 2) await atomicWrite(file, latest);
    }
    log.stamp = await stamp(file);
    return log;
  }

  async search(query: string, offset = 0, limit = 80) {
    const key = query.trim().toLowerCase();
    if (!key) return [];
    const hits: ChatHit[] = [];
    for (const chat of await this.list()) {
      for (const m of (await this.log(chat.id)).messages) {
        let text = this.text.get(m);
        if (text === undefined) {
          text = m.text.toLowerCase();
          this.text.set(m, text);
        }
        const at = text.indexOf(key);
        if (at < 0) continue;
        hits.push({ chatId: chat.id, chatTitle: chat.title, messageId: m.id, role: m.role,
          snippet: m.text.slice(Math.max(at - 90, 0), at + 160), createdAt: m.createdAt });
      }
    }
    return hits.sort((a, b) => b.createdAt - a.createdAt).slice(offset, offset + limit);
  }
}
