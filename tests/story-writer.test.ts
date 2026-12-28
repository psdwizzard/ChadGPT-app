import { expect, test } from 'vitest';
import type { ChadEvent } from '../core/contract';
import { createStoryWriter } from '../electron/storyWriter';

function setup(lock?: (locked: boolean) => Promise<void>) {
  const log: string[] = [];
  const state = { root: '/story' as string | null };
  let chain: Promise<unknown> = Promise.resolve();
  const queue = <T>(fn: () => Promise<T>) => {
    const run = chain.then(fn);
    chain = run.catch(() => undefined);
    return run;
  };
  const write = createStoryWriter({
    root: () => state.root,
    queue,
    away: (root) => log.push(`away ${root}`),
    lock: async (locked) => {
      log.push(locked ? 'lock' : 'unlock');
      await lock?.(locked);
    },
    emit: (e: ChadEvent) => log.push(e.type),
  });
  const save = (name: string, started?: () => void, until?: Promise<void>) => write(async (book) => {
    log.push(`${name} start`);
    started?.();
    await until;
    log.push(`${name} end`);
    return { paths: [name], value: `${book}/${name}` };
  });
  return { log, state, queue, write, save };
}

test('writes never overlap, and the UI reloads before the editor resumes', async () => {
  const { log, save } = setup();
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const both = Promise.all([save('a', started.resolve, gate.promise), save('b')]);
  await started.promise;
  gate.resolve();
  await both;
  expect(log).toEqual(['lock', 'a start', 'a end', 'story-changed', 'unlock', 'lock', 'b start', 'b end', 'story-changed', 'unlock']);
});

test('nothing is written when the editor cannot save, and the next write still works', async () => {
  let fail = true;
  const { log, save } = setup(async (locked) => {
    if (locked && fail) throw new Error('busy');
  });
  await expect(save('a')).rejects.toThrow('busy');
  expect(log).toEqual(['lock', 'unlock']);
  fail = false;
  await expect(save('b')).resolves.toBe('/story/b');
});

test('a write still lands in its own book after another is opened, without touching the editor there', async () => {
  const { log, state, queue, save } = setup();
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const first = save('a', started.resolve, gate.promise);
  const second = save('b');
  await started.promise;
  // Changing books waits its turn, so it can't happen halfway through a write.
  const opened = queue(async () => { state.root = '/other'; });
  const third = save('c');
  gate.resolve();
  await opened;
  expect(await Promise.all([first, second, third])).toEqual(['/story/a', '/story/b', '/story/c']);
  expect(log.slice(-3)).toEqual(['c start', 'c end', 'away /story']);
  state.root = null;
  await expect(save('d')).rejects.toThrow('Open a story');
});
