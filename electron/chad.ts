// Builds the ChadGPT modules and connects them to the window, the open story and each other.
import { app, BrowserWindow, ipcMain, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChadApi, ChadEvent, Module, ModuleContext } from '../core/contract';
import { createAccountModule } from './account';
import { createAgentModule } from './agent';
import { createClipModule } from './clip';
import { config } from './config';
import { createFalModule } from './fal';
import { currentRoot, documentsDir, gitLocked, handlers, openAt, storyQueued, wroteAway } from './handlers';
import { createStoryModule } from './story';
import { createStoryWriter } from './storyWriter';
import { createVoiceModule } from './voice';

const LOCK_TIMEOUT_MS = 8000;

const windows = () => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && !w.webContents.isLoading());

function emit(event: ChadEvent) {
  for (const w of windows()) w.webContents.send('gs:event', event);
}

/** Ask each window to pause (after saving) or resume its editors, and wait for the answer. */
async function lock(locked: boolean) {
  await Promise.all(windows().map((w) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const id = randomUUID();
    const finish = (error?: Error) => {
      clearTimeout(timer);
      ipcMain.removeListener('gs:story-locked', answer);
      w.removeListener('closed', closed);
      if (error) reject(error);
      else resolve();
    };
    const answer = (_e: unknown, reply: { id: string; error?: string }) => {
      if (reply.id === id) finish(reply.error ? new Error(reply.error) : undefined);
    };
    const closed = () => finish();
    const timer = setTimeout(() => finish(new Error('The book was busy saving, so nothing was changed. Try again.')), LOCK_TIMEOUT_MS);
    ipcMain.on('gs:story-locked', answer);
    w.once('closed', closed);
    w.webContents.send('gs:story-lock', { id, locked });
    return promise;
  }));
}

const resourcesDir = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'resources');

async function openExternal(url: string) {
  const { protocol } = new URL(url);
  if (protocol === 'https:' || protocol === 'http:') return shell.openExternal(url);
  // The clipper folder is the only thing on disk a module may open.
  if (protocol === 'file:' && path.basename(fileURLToPath(url)) === 'clipper') {
    const problem = await shell.openPath(fileURLToPath(url));
    if (problem) throw new Error(problem);
    return;
  }
  throw new Error('That link can’t be opened.');
}

export function createChad(): Module<ChadApi> {
  const ctx: ModuleContext = {
    dataDir: app.getPath('userData'),
    resourcesDir,
    root: currentRoot,
    emit,
    openExternal,
    secrets: { get: config.getSecret, set: config.setSecret },
    prefs: { get: config.getPrefs, set: config.setPrefs },
    writeStory: createStoryWriter({ root: currentRoot, queue: storyQueued, lock, emit, away: wroteAway }),
    gitLocked,
  };
  const agent = createAgentModule(ctx);
  const fal = createFalModule(ctx);
  const story = createStoryModule(ctx, { runner: agent.runner, sources: [fal.source] });
  const voice = createVoiceModule(ctx);
  const account = createAccountModule(ctx, { openStory: openAt, projects: handlers.projects, documentsDir: documentsDir() });
  const clip = createClipModule(ctx);
  return {
    api: { ...agent.api, ...fal.api, ...story.api, ...voice.api, ...account.api, ...clip.api },
    async dispose() {
      // Story first: it stops running turns, which still need the brains and fal.
      await story.dispose();
      await Promise.allSettled([agent, fal, voice, account, clip].map((m) => m.dispose()));
    },
  };
}
