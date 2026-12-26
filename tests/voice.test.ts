import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { DEFAULT_PREFS, type ChadEvent, type Module, type ModuleContext, type VoiceApi } from '../core/contract';
import { createVoiceModule } from '../electron/voice';
import { spokenText } from '../src/voice/player';
import { bestWindow, encodeWav, MAX, MIN, RATE } from '../src/voice/wav';

let dir: string;
let ctx: ModuleContext;
let reader: Module<VoiceApi>;
let events: ChadEvent[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'voice-'));
  let prefs = { ...DEFAULT_PREFS };
  events = [];
  ctx = {
    dataDir: dir, resourcesDir: dir, emit: event => { events.push(event); },
    prefs: { get: () => prefs, set: patch => prefs = { ...prefs, ...patch } },
  } as ModuleContext;
  reader = createVoiceModule(ctx);
});

afterEach(async () => {
  await reader.dispose();
  await rm(dir, { recursive: true, force: true });
});

test('missing engine still offers Bray and the 19 starter voices without spawning a process', async () => {
  const voices = await reader.api.listVoices();
  expect(voices[0]).toEqual({ id: 'bray', name: 'Bray', builtIn: true });
  expect(new Set(voices.map(v => v.id)).size).toBe(20);
  expect(events).toEqual([]);
  expect((await reader.api.startVoice()).state).toBe('missing');
  await expect(reader.api.speechUrl('Hello.', 'bray')).rejects.toThrow(/Reinstall/);
});

test('trim finds speech rather than leading silence; a saved voice survives restart and removal restores Bray', async () => {
  const samples = new Float32Array(MAX + RATE * 10);
  for (let i = RATE * 10; i < samples.length; i++) samples[i] = Math.sin(i * 0.04);
  const { start, end } = bestWindow(samples);
  expect(start).toBe(RATE * 10);
  const wav = encodeWav(samples.subarray(start, end));
  const voice = await reader.api.addVoice('  Ada  ', wav);
  expect(voice.name).toBe('Ada');
  await expect(reader.api.addVoice('ada', wav)).rejects.toThrow(/taken/);
  ctx.prefs.set({ voice: voice.id });
  await reader.dispose();
  reader = createVoiceModule(ctx);
  expect(await reader.api.listVoices()).toContainEqual(voice);
  await expect(reader.api.removeVoice('../voices')).rejects.toThrow();
  await expect(reader.api.removeVoice('bray')).rejects.toThrow();
  await reader.api.removeVoice(voice.id);
  expect(ctx.prefs.get().voice).toBe('bray');
  expect(await reader.api.listVoices()).not.toContainEqual(voice);
});

test('bad audio and out-of-range samples cannot be saved', async () => {
  const audio = new Float32Array(MAX + 1).fill(0.1);
  expect(() => encodeWav(new Float32Array(MIN))).toThrow(/quiet/);
  for (const length of [MIN - 1, MAX + 1]) {
    await expect(reader.api.addVoice('X', encodeWav(audio.subarray(0, length)))).rejects.toThrow(/3 to 30/);
  }
  const invalid = encodeWav(audio.subarray(0, MIN));
  invalid[24] = 0;
  await expect(reader.api.addVoice('X', invalid)).rejects.toThrow(/3 to 30/);
});

test('reads prose, link labels, lists and emphasis, not Markdown, images or fenced code', () => {
  expect(spokenText('# Title\n\n- **Ada** and [Ben](https://example.org)\n- *Hello*, [[Bridge|the bridge]]!\n\n![pic](a.png)\n```js\ncode()\n```'))
    .toBe('Title Ada and Ben Hello, the bridge!');
});

test.runIf(process.env.CHAD_VOICE_TEST === '1')('real engine: concurrent cold start, authenticated loopback, single-use WAV and clean exit', async () => {
  reader = createVoiceModule({ ...ctx, resourcesDir: resolve('resources') });
  const { api } = reader;
  expect((await api.voiceStatus()).state).toBe('stopped');
  const [url, ready] = await Promise.all([api.speechUrl('Hello. This is Bray.', 'bray'), api.startVoice()]);
  expect(ready).toMatchObject({ state: 'ready', canClone: true });
  expect(events.map(e => e.type === 'voice-status' && e.status.state)).toEqual(['starting', 'ready']);
  const { origin, hostname, port } = new URL(url);
  expect(hostname).toBe('127.0.0.1');
  expect(port).not.toBe('8020');
  expect(url).not.toContain('Hello');
  expect((await fetch(`${origin}/speech`, { method: 'POST' })).status).toBe(403);
  expect((await fetch(`${origin}/health`)).status).toBe(403);
  const res = await fetch(url);
  expect(res.headers.get('content-type')).toBe('audio/wav');
  const wav = Buffer.from(await res.arrayBuffer());
  expect(wav.readUInt32LE(24)).toBe(RATE);
  expect(wav.length).toBeGreaterThan(24044);
  expect((await fetch(url)).status).toBe(404);
  await expect(api.speechUrl('No.', '../../sample')).rejects.toThrow(/missing/);
  const starter = await fetch(await api.speechUrl('This is Anna.', 'starter-anna'));
  expect((await starter.arrayBuffer()).byteLength).toBeGreaterThan(24044);
  await reader.dispose();
  await expect(fetch(url)).rejects.toThrow();
}, 120_000);
