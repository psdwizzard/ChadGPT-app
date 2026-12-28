import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { servePart } from '../electron/serveFile';

it('serves the part of a video a player asks for, so it can be skipped through', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'serve-'));
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'film.mp4');
  await fs.writeFile(file, '0123456789');
  const ask = async (range: string) => {
    const reply = await servePart(file, range);
    return [reply.status, reply.headers.get('content-range'), await reply.text()];
  };
  expect(await ask('bytes=0-')).toEqual([206, 'bytes 0-9/10', '0123456789']);
  expect(await ask('bytes=4-6')).toEqual([206, 'bytes 4-6/10', '456']);
  expect(await ask('bytes=8-500')).toEqual([206, 'bytes 8-9/10', '89']);
  expect(await ask('bytes=-3')).toEqual([206, 'bytes 7-9/10', '789']);
  for (const bad of ['bytes=10-', 'bytes=-', 'lines=1-2', 'bytes=6-2']) expect(await ask(bad)).toEqual([416, 'bytes */10', '']);
  expect((await servePart(file, 'bytes=0-')).headers.get('content-type')).toBe('video/mp4');
  expect((await servePart(path.join(dir, 'gone.mp4'), 'bytes=0-')).status).toBe(404);
});
