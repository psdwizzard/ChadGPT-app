// Runs story writes from the main process one at a time. In the open book the editor is paused and
// saved first, so Chad and the writer can never overwrite each other. Other books have no editor.
import type { ChadEvent, ModuleContext } from '../core/contract';

type Options = {
  /** The open book. It only changes between two jobs of `queue`. */
  root(): string | null;
  queue<T>(fn: () => Promise<T>): Promise<T>;
  /** Pause (true) or resume (false) the editor. Resolves once the UI has saved everything. */
  lock(locked: boolean): Promise<void>;
  emit(event: ChadEvent): void;
  /** Something was written in a book that isn't open. */
  away(root: string): void;
};

export function createStoryWriter({ root, queue, lock, emit, away }: Options): ModuleContext['writeStory'] {
  // Without a book this is meant for the one open now, even if another is opened before its turn comes.
  return (fn, book = root()) => {
    if (!book) return Promise.reject(new Error('Open a story first.'));
    return queue(async () => {
      if (root() !== book) {
        // Nothing to reload: a book is read from disk when it is opened.
        try { return (await fn(book)).value; }
        finally { away(book); }
      }
      try {
        // If the editor can't confirm its save, stop: writing now could lose typed words.
        await lock(true);
        const { paths, change, value } = await fn(book);
        if (paths.length) emit({ type: 'story-changed', paths, change });
        return value;
      } finally {
        await lock(false).catch(() => undefined);
      }
    });
  };
}
