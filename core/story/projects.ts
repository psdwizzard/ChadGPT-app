import fs from 'node:fs/promises';
import path from 'node:path';
import type { ChatInfo } from '../contract';
import { isProject, readSettings } from '../project';

export type ProjectSummary = { root: string; name: string; updatedAt: number; chats: Pick<ChatInfo, 'id' | 'title' | 'updatedAt'>[] };

async function summary(root: string): Promise<ProjectSummary | null> {
  if (!(await isProject(root).catch(() => false))) return null;
  const dir = path.join(root, '.gitscribe/chats');
  const ids = await fs.readdir(dir).catch(() => []);
  const chats = await Promise.all(ids.map(async (id) => {
    try {
      const chat: ChatInfo = JSON.parse(await fs.readFile(path.join(dir, id, 'chat.json'), 'utf8'));
      return chat.archived ? null : { id: chat.id, title: chat.title, updatedAt: chat.updatedAt };
    } catch {
      return null; // One unreadable chat must not hide the project.
    }
  }));
  const open = chats.filter((chat) => chat !== null).sort((a, b) => b.updatedAt - a.updatedAt);
  const { name } = await readSettings(root).catch(() => ({ name: path.basename(root) }));
  return { root, name, chats: open, updatedAt: open[0]?.updatedAt ?? (await fs.stat(root)).birthtimeMs };
}

/** Every project the writer has: those opened before and any others in the ChadGPT folder. Newest work first. */
export async function listProjects(recent: string[], home: string) {
  const inside = (await fs.readdir(home, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => path.join(home, e.name));
  const found = await Promise.all([...new Set([...recent, ...inside])].map(summary));
  return found.filter((p) => p !== null).sort((a, b) => b.updatedAt - a.updatedAt);
}
