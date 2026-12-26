import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DeviceCode, GitHubStatus, ModuleContext } from '../../core/contract';
import { installGh } from './install';

const windows = process.platform === 'win32';
const loginArgs = ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web',
  '--insecure-storage', '--scopes', 'repo', '--skip-ssh-key',
  '--no-expiring']; // we keep only the token, so gh could not renew one that expires
const failed = 'GitHub didn’t finish signing you in. Try again or skip backup.';

export function environment(dir: string) {
  // Don't inherit GH_TOKEN, GITHUB_TOKEN, debug flags or the owner's git settings.
  const env: NodeJS.ProcessEnv = {
    HOME: dir, USERPROFILE: dir, GH_CONFIG_DIR: dir, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1',
    GH_BROWSER: path.join(dir, 'no-browser'), GH_NO_UPDATE_NOTIFIER: '1', GH_TELEMETRY: 'off',
    GH_CACHE_DIR: path.join(dir, 'cache'), NO_COLOR: '1', GIT_CONFIG_GLOBAL: path.join(dir, '.gitconfig'),
  };
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'HTTPS_PROXY', 'NO_PROXY']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

export function run(file: string, dir: string, args: string[], signal: AbortSignal, onPrompt?: (text: string) => void,
  env: NodeJS.ProcessEnv = environment(dir)) {
  signal.throwIfAborted();
  const child = spawn(file, args, { cwd: dir, env, windowsHide: true, detached: !windows,
    stdio: ['ignore', 'pipe', 'pipe'] });
  function kill() {
    if (!child.pid) return;
    if (!windows) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL');
      }
    } else if (child.exitCode === null && child.signalCode === null) {
      const taskkill = path.join(process.env.SystemRoot!, 'System32', 'taskkill.exe');
      const tree = spawn(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
      tree.once('error', () => child.kill());
      tree.once('exit', code => { if (code) child.kill(); });
    }
  }
  signal.addEventListener('abort', kill, { once: true });
  if (!windows) child.once('exit', kill);
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let output = '';
  function consume(chunk: string) {
    output = (output + chunk).slice(-8192);
    onPrompt?.(output);
  }
  child.stdout.setEncoding('utf8').on('data', consume);
  if (onPrompt) child.stderr.setEncoding('utf8').on('data', consume);
  else child.stderr.resume();
  // Only close guarantees both streams have drained and Windows has released the files.
  child.once('error', kill);
  child.once('close', code => {
    signal.removeEventListener('abort', kill);
    if (signal.aborted) reject(signal.reason);
    else if (code !== 0) reject(new Error(failed));
    else resolve(output);
  });
  return promise;
}

export interface Login {
  code: Promise<DeviceCode>;
  finish(): Promise<GitHubStatus>;
  cancel(): Promise<void>;
}

export function beginLogin(ctx: ModuleContext): Login {
  const controller = new AbortController();
  const { signal } = controller;
  const prompt = Promise.withResolvers<DeviceCode>();
  const opened = Promise.withResolvers<void>();
  const timeout = () => controller.abort(new Error('GitHub sign-in timed out. Get a new code and try again.'));
  let timer = setTimeout(timeout, 180_000);
  let code: DeviceCode | undefined;
  let finishing: Promise<GitHubStatus> | undefined;

  async function login(): Promise<GitHubStatus> {
    const file = await installGh(ctx.dataDir, signal);
    signal.throwIfAborted();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chad-github-'));
    try {
      // --insecure-storage puts the new credential here. gh may still touch existing keychain entries.
      const result = await run(file, dir, loginArgs, signal, text => {
        if (code) return;
        // "One-time code (ABCD-1234) copied to clipboard", or "…your one-time code: ABCD-1234" where it can't copy.
        const userCode = /one-time code:?\s*\(?([A-Z0-9]{4}-[A-Z0-9]{4})\b/i.exec(text)?.[1];
        const verificationUrl = /https:\/\/github\.com\/login\/device\b/.exec(text)?.[0];
        if (!userCode || !verificationUrl) return;
        clearTimeout(timer);
        timer = setTimeout(timeout, 15 * 60_000);
        code = { userCode, verificationUrl, expiresAt: Date.now() + 15 * 60_000 };
        prompt.resolve(code);
      });
      if (!code) throw new Error(failed);
      // A code entered manually may finish before the writer clicks Open GitHub.
      await opened.promise;
      signal.throwIfAborted();
      const token = (await run(file, dir, ['auth', 'token'], signal)).trim();
      if (!token || /\s/.test(token)) throw new Error(failed);
      signal.throwIfAborted();
      ctx.secrets.set('github', token);
      const login = /Logged in as ([\w-]+)/i.exec(result)?.[1];
      return { configured: true, signedIn: true, login };
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  signal.addEventListener('abort', () => opened.resolve(), { once: true });
  const done = login().finally(() => clearTimeout(timer));
  // The process may fail either side of the handoff between the two IPC requests.
  void done.catch(error => prompt.reject(signal.reason ?? error));
  return {
    code: prompt.promise,
    async finish() {
      signal.throwIfAborted();
      if (!code) throw new Error(failed);
      if (!finishing) {
        finishing = ctx.openExternal(code.verificationUrl).then(() => {
          opened.resolve();
          return done;
        }, async () => {
          controller.abort(new Error(failed));
          await done.catch(() => undefined);
          throw new Error('Couldn’t open your browser. Check your default browser and try again.');
        });
      }
      return finishing;
    },
    async cancel() {
      controller.abort(new Error('GitHub sign-in was cancelled.'));
      await done.catch(() => undefined);
    },
  };
}
