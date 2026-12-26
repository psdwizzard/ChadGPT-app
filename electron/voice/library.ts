import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModuleContext, Voice } from '../../core/contract';
import starters from '../../voice-engine/starters.json';

const builtins: Voice[] = [{ id: 'bray', name: 'Bray', builtIn: true }, ...Object.keys(starters).map(key => ({
  id: `starter-${key}`, name: key.split('_').map(s => s[0].toUpperCase() + s.slice(1)).join(' '), builtIn: true,
}))];
const customId = /^[0-9a-f]{32}$/;

// The wizard emits canonical 24 kHz PCM. Don't pass arbitrary files, rates or
// chunk lengths from the renderer to the inference process.
function validate(wav: Uint8Array) {
  const invalid = new Error('Pick 3 to 30 seconds of clear speech.');
  if (!(wav instanceof Uint8Array) || wav.length < 144044 || wav.length > 1440044 || wav.length % 2) throw invalid;
  const b = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.readUInt32LE(4) !== b.length - 8 ||
      b.toString('ascii', 8, 16) !== 'WAVEfmt ' || b.readUInt32LE(16) !== 16 || b.readUInt16LE(20) !== 1 ||
      b.readUInt16LE(22) !== 1 || b.readUInt32LE(24) !== 24000 || b.readUInt32LE(28) !== 48000 ||
      b.readUInt16LE(32) !== 2 || b.readUInt16LE(34) !== 16 || b.toString('ascii', 36, 40) !== 'data' ||
      b.readUInt32LE(40) !== b.length - 44) throw invalid;
  for (let i = 44; i < b.length; i += 2) if (Math.abs(b.readInt16LE(i)) > 100) return;
  throw new Error('That clip is too quiet. Try another recording.');
}

export function library(dir: string, prefs: ModuleContext['prefs']) {
  async function listVoices(): Promise<Voice[]> {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const ids = (await readdir(dir, { withFileTypes: true })).filter(d => d.isDirectory() && customId.test(d.name));
      const custom = await Promise.all(ids.map(async ({ name: id }) => ({
        id, name: await readFile(join(dir, id, 'name.txt'), 'utf8'), builtIn: false,
      })));
      return [...builtins, ...custom.sort((a, b) => a.name.localeCompare(b.name))];
    } catch {
      throw new Error('Could not open your voices. Check that the app can read its folder.');
    }
  }

  async function addVoice(name: string, wav: Uint8Array): Promise<Voice> {
    if (typeof name !== 'string' || !name.trim() || name.length > 64) throw new Error('Give this voice a short name.');
    validate(wav);
    name = name.trim();
    if ((await listVoices()).some(v => v.name.toLowerCase() === name.toLowerCase())) {
      throw new Error('That name is taken. Pick another.');
    }
    const id = randomBytes(16).toString('hex');
    const staging = join(dir, `.${id}`);
    try {
      await mkdir(staging, { mode: 0o700 });
      await writeFile(join(staging, 'name.txt'), name);
      await writeFile(join(staging, 'sample.wav'), wav);
      await rename(staging, join(dir, id));
      return { id, name, builtIn: false };
    } catch {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw new Error('Could not save this voice. Check your free space and try again.');
    }
  }

  async function removeVoice(id: string) {
    if (typeof id !== 'string' || !customId.test(id)) throw new Error('You can only remove voices you added.');
    try {
      await rm(join(dir, id), { recursive: true });
    } catch {
      throw new Error('Could not remove that voice. Check your list and try again.');
    }
    if (prefs.get().voice === id) prefs.set({ voice: 'bray' });
  }
  return { listVoices, addVoice, removeVoice };
}
