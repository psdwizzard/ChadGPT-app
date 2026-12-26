// Runs story writes from the main process one at a time, with the editor paused and saved, so
// Chad and the writer can never overwrite each other.
import type { ChadEvent, ModuleContext } from '../core/contract';

type Options = {
  root(): string | null;
  /** Pause (true) or resume (false) the editor. Resolves once the UI has saved everything. */
  lock(locked: boolean): Promise<void>;
  emit(event: ChadEvent): void;
};

export function createStoryWriter({ root, lock, emit }: Options): ModuleContext['writeStory'] {
  let chain: Promise<unknown> = Promise.resolve();
  return (fn) => {
    // The story this write was meant for. It must not land in another one opened meanwhile.
    const wanted = root();
    const run = chain.then(async () => {
      const check = () => {
        if (!wanted) throw new Error('Open a story first.');
        if (root() !== wanted) throw new Error('A different story was opened, so this change was not saved.');
        return wanted;
      };
      check();
      try {
        // If the editor can't confirm its save, stop: writing now could lose typed words.
        await lock(true);
        const { paths, change, value } = await fn(check());
        if (paths.length) emit({ type: 'story-changed', paths, change });
        return value;
      } finally {
        await lock(false).catch(() => undefined);
      }
    });
    chain = run.catch(() => undefined);
    return run;
  };
}
