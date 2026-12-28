// Everything the UI can ask the main process to do. The renderer calls these by name
// through window.gitscribe.invoke(); types flow to the UI via `Api` below.
import { BrowserWindow, dialog, shell, app } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import * as P from '../core/project';
import * as G from '../core/git';
import * as S from '../core/sync';
import { isAdventure } from '../core/adventure';
import { listProjects } from '../core/story/projects';
import { importImage } from '../core/images';
import { parseDoc } from '../core/doc';
import * as C from '../core/comments';
import * as K from '../core/compile';
import { buildDocx } from '../core/docx';
import { slugify } from '../core/doc';
import os from 'node:os';
import { config } from './config';
import type { Doc, SyncState, SyncTarget } from '../core/types';

let root: string | null = null;
let lastSyncFailure: Extract<SyncState, { state: 'offline' | 'error' }> | null = null;

function oneAtATime() {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn);
    chain = run.catch(() => undefined);
    return run;
  };
}

// Every git operation runs one at a time: an auto-commit must never land in the middle of a
// sync (it would commit a half-merged working tree).
export const gitLocked = oneAtATime();
/** Writes by Chad and changing books take turns, so a book never opens halfway through a write. */
export const storyQueued = oneAtATime();

/** Books Chad wrote in while another was open: not committed yet, and not backed up yet. */
const uncommitted = new Set<string>();
const unsynced = new Set<string>();
export function wroteAway(book: string) {
  uncommitted.add(book);
  unsynced.add(book);
}

export function currentRoot() {
  return root;
}

/** An isolated run (tests, the installer check) must never touch the real Documents. */
export function documentsDir() {
  return process.env.GITSCRIBE_USER_DATA ? path.join(app.getPath('userData'), 'Documents') : app.getPath('documents');
}

function need(): string {
  if (!root) throw new Error('No project is open.');
  return root;
}

function author() {
  return config.get().author ?? { name: 'GitScribe Writer', email: 'writer@gitscribe.local' };
}

export async function openAt(dir: string) {
  if (!(await P.isProject(dir))) throw new Error('That folder is not a GitScribe project.');
  await storyQueued(async () => {
    root = dir;
    lastSyncFailure = null;
  });
  await G.ensureRepo(dir);
  config.addRecent(dir);
  return projectInfo();
}

async function projectInfo() {
  const r = need();
  return {
    root: r,
    settings: await P.readSettings(r),
    ...await S.connection(r),
  };
}

const win = () => BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];

export const handlers = {
  // ---- app / settings
  async appState() {
    const c = config.get();
    return {
      recent: c.recent,
      lastProject: c.lastProject,
      author: c.author,
      hasToken: !!config.getToken(),
      theme: c.theme ?? 'dark',
      version: app.getVersion(),
      platform: process.platform,
    };
  },
  async setAuthor(a: { name: string; email: string }) {
    config.patch({ author: a });
  },
  async setToken(token: string | null) {
    config.setToken(token?.trim() || null);
  },
  async setTheme(theme: 'dark' | 'light') {
    config.patch({ theme });
  },
  async openExternal(url: string) {
    if (/^https:\/\//.test(url)) await shell.openExternal(url);
  },
  async forgetRecent(dir: string) {
    config.removeRecent(dir);
  },

  // ---- projects
  /** Every project with its chats, for the sidebar. */
  async projects() {
    return listProjects(config.get().recent, path.join(documentsDir(), 'ChadGPT'));
  },
  async openProjectDialog() {
    const r = await dialog.showOpenDialog(win(), { title: 'Open a GitScribe project', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    return openAt(r.filePaths[0]);
  },
  async openProject(dir: string) {
    return openAt(dir);
  },
  async createProject(name: string) {
    const r = await dialog.showOpenDialog(win(), {
      title: 'Choose where to keep the project',
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: 'Create here',
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const dir = path.join(r.filePaths[0], name.replace(/[\\/:*?"<>|]/g, '-').trim() || 'My Game');
    try {
      await fs.access(dir);
      throw new Error(`A folder named "${path.basename(dir)}" already exists there.`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    await P.createProject(dir, name);
    await G.ensureRepo(dir);
    await gitLocked(() => G.commitAll(dir, author(), 'Created project'));
    return openAt(dir);
  },
  async cloneProject(url: string, target: SyncTarget) {
    const r = await dialog.showOpenDialog(win(), {
      title: 'Choose where to download the project',
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: 'Download here',
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const dir = await gitLocked(() => S.downloadProject(r.filePaths[0], url.trim(), target, author(), config.getToken()));
    return openAt(dir);
  },
  async closeProject() {
    await storyQueued(async () => {
      root = null;
      lastSyncFailure = null;
    });
    config.patch({ lastProject: undefined });
  },
  async projectInfo() {
    return projectInfo();
  },
  async saveSettings(patch: Partial<Awaited<ReturnType<typeof P.readSettings>>>) {
    const r = need();
    const s = { ...(await P.readSettings(r)), ...patch };
    await P.writeSettings(r, s);
    return s;
  },
  async setRemote(url: string, target: SyncTarget) {
    const r = need();
    await gitLocked(() => S.configure(r, url.trim(), target));
    lastSyncFailure = null;
  },

  // ---- binder & documents
  async binder() {
    return P.readBinder(need());
  },
  async readDoc(rel: string) {
    return P.readDoc(need(), rel);
  },
  async saveDoc(doc: Doc) {
    await P.saveDoc(need(), doc);
  },
  async createDoc(folder: string, type: string, title: string) {
    return P.createDoc(need(), folder, type, title);
  },
  async createFolder(parent: string, title: string) {
    return P.createFolder(need(), parent, title);
  },
  async moveNode(rel: string, targetFolder: string, before?: string | null) {
    return P.moveNode(need(), rel, targetFolder, before);
  },
  async renameNode(rel: string, title: string, previous?: string) {
    return P.renameNode(need(), rel, title, previous);
  },
  async trashNode(rel: string) {
    return P.trashNode(need(), rel);
  },
  /** Light-weight index for search, links and backlinks. */
  async allDocs() {
    const r = need();
    const paths = await P.listDocs(r);
    return Promise.all(
      paths.map(async (p) => {
        const text = await fs.readFile(path.join(r, p), 'utf8');
        const { meta, body } = parseDoc(text, path.basename(p, '.md'));
        return { path: p, meta, body };
      }),
    );
  },

  // ---- comments
  async getComments(docId: string) {
    return C.readComments(need(), docId);
  },
  async saveComments(docId: string, comments: C.Comment[]) {
    await C.writeComments(need(), docId, comments);
  },
  async commentCounts() {
    return C.openCommentCounts(need());
  },

  // ---- images
  async importImage(docRel: string, data: Uint8Array, name: string) {
    return importImage(need(), docRel, data, name);
  },
  async pickImages(docRel: string) {
    const r = await dialog.showOpenDialog(win(), {
      title: 'Add images',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp'] }],
    });
    if (r.canceled) return [];
    const out = [];
    for (const f of r.filePaths) out.push(await importImage(need(), docRel, await fs.readFile(f), path.basename(f)));
    return out;
  },
  /** Save generated text (exports) wherever the writer chooses. Returns the saved path or null. */
  async exportFile(defaultName: string, content: string, filterName: string, extensions: string[]) {
    // Tests set GITSCRIBE_EXPORT_DIR to skip the save dialog.
    if (process.env.GITSCRIBE_EXPORT_DIR) {
      const p = path.join(process.env.GITSCRIBE_EXPORT_DIR, defaultName);
      await fs.writeFile(p, content);
      return p;
    }
    const r = await dialog.showSaveDialog(win(), {
      title: 'Export',
      defaultPath: path.join(app.getPath('documents'), defaultName),
      filters: [{ name: filterName, extensions }],
    });
    if (r.canceled || !r.filePath) return null;
    await fs.writeFile(r.filePath, content);
    return r.filePath;
  },
  /** Which of these project-relative paths exist (used to find missing images). */
  async filesExist(paths: string[]) {
    const r = need();
    const out: string[] = [];
    for (const p of paths) {
      try {
        await fs.access(P.abs(r, p));
        out.push(p);
      } catch {
        /* missing or outside the project */
      }
    }
    return out;
  },
  /** The adventure as its readers will get it, for playing inside the app. */
  async playAdventure() {
    const r = need();
    return K.buildAdventure(r, await K.collect(r, ['Manuscript']), await K.projectTitle(r));
  },
  // ---- compile
  async compile(opts: K.CompileOptions) {
    const r = need();
    const title = await K.projectTitle(r);
    const chosen = await K.collect(r, opts.folders);
    const branching = isAdventure(await P.readSettings(r), chosen.flatMap((i) => i.kind === 'doc' ? [i.doc] : []));
    const items = branching && ['markdown', 'html', 'docx', 'pdf'].includes(opts.format) ? K.printedAdventure(chosen) : chosen;
    const docCount = items.filter((i) => i.kind === 'doc').length;
    if (!docCount) throw new Error('Nothing to compile: the chosen folders have no documents.');
    const slug = slugify(title);
    const testDir = process.env.GITSCRIBE_EXPORT_DIR;

    const pickFile = async (ext: string, label: string) => {
      if (testDir) return path.join(testDir, `${slug}.${ext}`);
      const res = await dialog.showSaveDialog(win(), { title: `Compile to ${label}`, defaultPath: path.join(app.getPath('documents'), `${slug}.${ext}`), filters: [{ name: label, extensions: [ext] }] });
      return res.canceled || !res.filePath ? null : res.filePath;
    };
    const pickFolder = async (suffix: string) => {
      let parent = testDir;
      if (!parent) {
        const res = await dialog.showOpenDialog(win(), { title: 'Choose where to put the compiled folder', defaultPath: app.getPath('documents'), properties: ['openDirectory', 'createDirectory'], buttonLabel: 'Compile here' });
        if (res.canceled || !res.filePaths[0]) return null;
        parent = res.filePaths[0];
      }
      let dir = path.join(parent, `${slug}-${suffix}`);
      for (let i = 2; await fs.access(dir).then(() => true, () => false); i++) dir = path.join(parent, `${slug}-${suffix}-${i}`);
      return dir;
    };
    const writeAll = async (dir: string, files: K.Built['files']) => {
      for (const f of files) {
        const p = path.join(dir, ...f.path.split('/'));
        await fs.mkdir(path.dirname(p), { recursive: true });
        await fs.writeFile(p, f.data);
      }
    };

    switch (opts.format) {
      case 'markdown': {
        const dir = await pickFolder('markdown');
        if (!dir) return null;
        await writeAll(dir, (await K.buildMarkdown(r, items, opts, title)).files);
        return { path: path.join(dir, `${slug}.md`), docs: docCount };
      }
      case 'wiki': {
        const dir = await pickFolder('wiki');
        if (!dir) return null;
        await writeAll(dir, (await K.buildWiki(r, items, title)).files);
        return { path: path.join(dir, 'index.html'), docs: docCount };
      }
      case 'gamedata': {
        const dir = await pickFolder('game-data');
        if (!dir) return null;
        await writeAll(dir, (await K.buildGameData(items, title)).files);
        return { path: dir, docs: docCount };
      }
      case 'adventure': {
        const file = await pickFile('html', 'Web page');
        if (!file) return null;
        await fs.writeFile(file, await K.buildAdventure(r, items, title));
        return { path: file, docs: docCount };
      }
      case 'html': {
        const file = await pickFile('html', 'Web page');
        if (!file) return null;
        await fs.writeFile(file, await K.buildHtml(r, items, opts, title));
        return { path: file, docs: docCount };
      }
      case 'docx': {
        const file = await pickFile('docx', 'Word document');
        if (!file) return null;
        await fs.writeFile(file, await buildDocx(r, items, opts, title));
        return { path: file, docs: docCount };
      }
      case 'pdf': {
        const file = await pickFile('pdf', 'PDF');
        if (!file) return null;
        const tmp = path.join(os.tmpdir(), `gitscribe-${Date.now()}.html`);
        await fs.writeFile(tmp, await K.buildHtml(r, items, opts, title));
        const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false } });
        try {
          await w.loadFile(tmp);
          const pdf = await w.webContents.printToPDF({ printBackground: true, pageSize: 'A4', margins: { top: 0.8, bottom: 0.8, left: 0.8, right: 0.8 }, displayHeaderFooter: false });
          await fs.writeFile(file, pdf);
        } finally {
          w.destroy();
          await fs.rm(tmp, { force: true });
        }
        return { path: file, docs: docCount };
      }
    }
  },
  async showFile(absPath: string) {
    shell.showItemInFolder(absPath);
  },
  async openFile(absPath: string) {
    await shell.openPath(absPath);
  },
  async revealInFolder(rel: string) {
    shell.showItemInFolder(P.abs(need(), rel));
  },

  // ---- history & sync
  async commitNow(message?: string) {
    const r = need();
    return gitLocked(() => G.commitAll(r, author(), message));
  },
  async snapshot(docRel: string, name: string) {
    const r = need();
    return gitLocked(() => G.snapshot(r, author(), docRel, name));
  },
  async history(docRel: string) {
    return G.fileHistory(need(), docRel);
  },
  async readAt(oid: string, docRel: string) {
    const text = await G.readFileAt(need(), oid, docRel);
    return text == null ? null : parseDoc(text, path.basename(docRel, '.md'));
  },
  async syncState() {
    if (!root) return { state: 'no-remote' as const };
    if (lastSyncFailure) return lastSyncFailure;
    return S.projectSyncState(root);
  },
  async sync() {
    const r = need();
    try {
      const result = await gitLocked(() => S.syncProject(r, author(), config.getToken()));
      if (result.ok) unsynced.delete(r);
      lastSyncFailure = result.ok ? null : /offline|reach/i.test(result.message)
        ? { state: 'offline', message: result.message }
        : { state: 'error', message: result.message };
      return result;
    } catch (e) {
      lastSyncFailure = { state: 'error', message: (e as Error).message };
      throw e;
    }
  },
};

export type Api = typeof handlers;

/** Last backup before the app closes. Work is already committed, so a failure only waits for next time. */
export async function backUpOnQuit() {
  const token = config.getToken();
  if (!token) return;
  for (const book of new Set([...(root ? [root] : []), ...unsynced])) {
    try {
      const { remote, target } = await S.connection(book);
      if (remote && !target.pullRequest) await gitLocked(() => S.syncProject(book, author(), token));
    } catch (e) {
      console.error('[chadgpt] last backup', e);
    }
  }
}

/** Called on a timer and when the window loses focus. */
export async function autoCommit() {
  const books = new Set([...(root ? [root] : []), ...uncommitted]);
  uncommitted.clear();
  for (const book of books) {
    try {
      await gitLocked(() => G.commitAll(book, author()));
    } catch (e) {
      if (book !== root) uncommitted.add(book);
      console.error('auto-commit failed', e);
    }
  }
}
