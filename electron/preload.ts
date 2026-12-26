import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('gitscribe', {
  invoke: async (name: string, ...args: unknown[]) => {
    const res = await ipcRenderer.invoke(`gs:${name}`, ...args);
    if (!res.ok) throw new Error(res.error);
    return res.value;
  },
  blur: () => ipcRenderer.send('gs:blur'),
  /** Main process asks the page to save everything before quitting. */
  onFlushRequest: (cb: () => Promise<void>) => {
    ipcRenderer.on('gs:flush-request', async () => {
      try {
        await cb();
      } finally {
        ipcRenderer.send('gs:flushed');
      }
    });
  },
  /** Chat text, story changes and progress from the main process. Returns an unsubscribe. */
  onChadEvent: (cb: (event: unknown) => void) => {
    const listener = (_e: unknown, event: unknown) => cb(event);
    ipcRenderer.on('gs:event', listener);
    return () => void ipcRenderer.removeListener('gs:event', listener);
  },
  /** Pause editors (saving first) while Chad writes to the story, then resume them. */
  onStoryLock: (cb: (locked: boolean) => Promise<void>) => {
    const listener = async (_e: unknown, { id, locked }: { id: string; locked: boolean }) => {
      try {
        await cb(locked);
        ipcRenderer.send('gs:story-locked', { id });
      } catch (err) {
        ipcRenderer.send('gs:story-locked', { id, error: (err as Error).message });
      }
    };
    ipcRenderer.on('gs:story-lock', listener);
    return () => void ipcRenderer.removeListener('gs:story-lock', listener);
  },
  platform: process.platform,
});
