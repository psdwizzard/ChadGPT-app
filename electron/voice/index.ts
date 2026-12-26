import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Module, ModuleContext, VoiceApi, VoiceStatus } from '../../core/contract';
import { library } from './library';

const windows = process.platform === 'win32';
const stopped: VoiceStatus = { state: 'stopped', canClone: false };
const missing: VoiceStatus = { state: 'missing', canClone: false, message: 'Voice files are missing. Reinstall ChadGPT to read aloud.' };
const failed: VoiceStatus = { state: 'error', canClone: false, message: 'The reader stopped. Try playing again.' };

function killTree(child: ChildProcessWithoutNullStreams) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (windows) {
    execFile('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, err => {
      if (err) child.kill();
    });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err; }
  }
}

export function createVoiceModule(ctx: ModuleContext): Module<VoiceApi> {
  const dir = join(ctx.resourcesDir, 'voice');
  const python = join(dir, 'python', windows ? 'python.exe' : 'bin/python3.12');
  const userDir = join(ctx.dataDir, 'voices');
  const installed = () => [python, join(dir, 'server.py'), join(dir, 'model.safetensors'),
    join(dir, 'tokenizer.json'), join(dir, 'voices', 'bray.safetensors')].every(p => existsSync(p));
  let status = installed() ? stopped : missing;
  let disposed = false;
  let engine: { child: ChildProcessWithoutNullStreams; base: string; token: string; closed: Promise<void> } | undefined;
  let starting: Promise<VoiceStatus> | undefined;

  function publish(next: VoiceStatus) {
    status = next;
    if (!disposed) ctx.emit({ type: 'voice-status', status });
    return status;
  }

  async function launch(): Promise<VoiceStatus> {
    if (!installed()) return publish(missing);
    publish({ state: 'starting', canClone: false });
    const token = randomBytes(32).toString('hex');
    const child = spawn(python, ['-I', '-B', 'server.py'], {
      cwd: dir, windowsHide: true, detached: !windows, stdio: 'pipe',
      env: { ...process.env, CHAD_VOICE_TOKEN: token, CHAD_VOICE_USER_DIR: userDir },
    });
    // Keep stdin open: its EOF tells the server to exit even if the app crashes.
    child.stderr.resume();
    const { promise: closed, resolve } = Promise.withResolvers<void>();
    child.once('close', () => {
      if (engine?.child === child) {
        engine = undefined;
        if (status.state === 'ready') publish(disposed ? stopped : failed);
      }
      resolve();
    });
    const session = engine = { child, base: '', token, closed };
    const lines = createInterface({ input: child.stdout });
    const timeout = setTimeout(() => killTree(child), 120_000);
    try {
      const ready = Promise.withResolvers<string>();
      lines.once('line', ready.resolve);
      child.once('error', ready.reject);
      child.once('close', () => ready.reject(new Error('Reader exited')));
      const { port } = JSON.parse(await ready.promise);
      if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 8020) throw new Error('Invalid port');
      session.base = `http://127.0.0.1:${port}`;
      const health = await fetch(`${session.base}/health`, {
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000), redirect: 'error',
      });
      if (!health.ok || !(await health.json()).canClone || disposed || engine !== session) throw new Error('Not ready');
      return publish({ state: 'ready', canClone: true });
    } catch {
      killTree(child);
      await closed;
      return publish(disposed ? stopped : failed);
    } finally {
      clearTimeout(timeout);
      lines.close();
    }
  }

  function startVoice() {
    if (disposed) return Promise.resolve(stopped);
    if (status.state === 'ready') return Promise.resolve(status);
    return starting ??= launch().finally(() => { starting = undefined; });
  }

  async function speechUrl(text: string, voiceId: string) {
    if (typeof text !== 'string' || !text.trim()) throw new Error('Choose some text to read.');
    const ready = await startVoice();
    if (!engine || ready.state !== 'ready') throw new Error(ready.message || 'The reader is closed.');
    const { base, token } = engine;
    const response = await fetch(`${base}/speech`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice: voiceId }), redirect: 'error', signal: AbortSignal.timeout(10_000),
    }).catch(() => { throw new Error(failed.message); });
    if (response.status === 400) throw new Error('That voice is missing. Choose another.');
    if (response.status === 413) throw new Error('Choose a shorter passage to read.');
    if (!response.ok) throw new Error(failed.message);
    const path = await response.text();
    if (!/^\/speech\/[a-f0-9]{48}\.wav$/.test(path)) throw new Error(failed.message);
    return base + path;
  }

  return {
    api: { voiceStatus: async () => status, startVoice, speechUrl, ...library(userDir, ctx.prefs) },
    async dispose() {
      disposed = true;
      if (engine) {
        killTree(engine.child);
        await engine.closed;
      }
      await starting;
      status = stopped;
    },
  };
}
