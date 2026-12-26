import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

// Run the installed folder directly, without the user's Python or Hub cache.
export async function smoke(dir) {
  const python = join(dir, 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3.12');
  const token = randomBytes(32).toString('hex');
  const child = spawn(python, ['-I', '-B', 'server.py'], {
    cwd: dir, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
    env: { ...process.env, CHAD_VOICE_TOKEN: token, CHAD_VOICE_USER_DIR: dir }, timeout: 120_000,
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([once(lines, 'line'), closed.then(() => { throw Error('Voice failed to start'); })]);
    const { port } = JSON.parse(line);
    assert.ok(Number.isInteger(port) && port > 0 && port !== 8020);
    const base = `http://127.0.0.1:${port}`;
    const headers = { Authorization: `Bearer ${token}` };
    const health = await fetch(`${base}/health`, { headers });
    assert.equal((await health.json()).canClone, true);
    const speech = await fetch(`${base}/speech`, {
      method: 'POST', headers, body: JSON.stringify({ voice: 'bray', text: 'Hello. Time to lift those fingers.' }),
    });
    assert.equal(speech.status, 201);
    const stream = await fetch(base + await speech.text());
    assert.equal(stream.headers.get('content-type'), 'audio/wav');
    const wav = Buffer.from(await stream.arrayBuffer());
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt32LE(24), 24000);
    assert.ok(wav.length > 24044 && wav.subarray(44).some(byte => byte !== 0));
    console.log(`Bray: ${((wav.length - 44) / 48000).toFixed(2)} s of PCM speech on port ${port}`);
  } finally {
    lines.close();
    child.stdin.end();
    await closed;
  }
}
