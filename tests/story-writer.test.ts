import { expect, test } from 'vitest';
import type { ChadEvent } from '../core/contract';
import { createStoryWriter } from '../electron/storyWriter';

function setup(lock?: (locked: boolean) => Promise<void>) {
  const log: string[] = [];
  const state = { root: '/story' as string | null };
  const write = createStoryWriter({
    root: () => state.root,
    lock: async (locked) => {
      log.push(locked ? 'lock' : 'unlock');
      await lock?.(locked);
    },
    emit: (e: ChadEvent) => log.push(e.type),
  });
  const save = (name: string, started?: () => void, until?: Promise<void>) => write(async () => {
    log.push(`${name} start`);
    started?.();
    await until;
    log.push(`${name} end`);
    return { paths: [name], value: name };
  });
  return { log, state, write, save };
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
  await expect(save('b')).resolves.toBe('b');
});

test('a queued write never lands in a story opened afterwards', async () => {
  const { log, state, save } = setup();
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const first = save('a', started.resolve, gate.promise);
  const second = save('b');
  await started.promise;
  state.root = '/other';
  gate.resolve();
  await first;
  await expect(second).rejects.toThrow('different story');
  expect(log).not.toContain('b start');
});
