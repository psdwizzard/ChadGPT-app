import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { BrainId } from '../../core/contract';

export type Launch = { file: string; dataDir: string; signal: AbortSignal; children: Set<Promise<number | null>> };
const windows = process.platform === 'win32';

function environment(id: BrainId, home: string, token?: string) {
  // In particular, never inherit API keys, provider overrides, plugins or NODE_OPTIONS.
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'TMP', 'TEMP', 'TMPDIR', 'SystemRoot', 'WINDIR',
    'APPDATA', 'LOCALAPPDATA', 'USER', 'USERNAME', 'COMSPEC', 'PATHEXT', 'PROGRAMFILES', 'ProgramData']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.HOME = home;
  if (windows) env.USERPROFILE = home;
  if (token) env.CHAD_MCP_TOKEN = token;
  if (id === 'chatgpt') env.CODEX_HOME = home;
  else Object.assign(env, {
    CLAUDE_CONFIG_DIR: home, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_ARTIFACT: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false', ENABLE_TOOL_SEARCH: 'false',
    CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0',
  });
  return env;
}

function killTree(child: ChildProcessWithoutNullStreams) {
  if (!child.pid) return;
  if (!windows) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) child.kill('SIGKILL');
    }
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  const taskkill = path.join(process.env.SystemRoot!, 'System32', 'taskkill.exe');
  const kill = spawn(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
  kill.once('error', () => child.kill());
  kill.once('exit', code => { if (code) child.kill(); });
}

/** One private process per operation. A turn's MCP authorization dies with it. */
export class Cli {
  readonly lines: AsyncIterableIterator<string>;
  readonly exit: Promise<number | null>;
  diagnostic = '';
  interrupt?: () => void;
  private timer?: NodeJS.Timeout;

  static async start(launch: Launch, id: BrainId, args: string[], token?: string) {
    const home = path.join(launch.dataDir, id === 'chatgpt' ? 'codex' : 'claude');
    const cwd = path.join(home, 'work');
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    launch.signal.throwIfAborted();
    const child = spawn(launch.file, args, {
      cwd, env: environment(id, home, token), windowsHide: true, detached: !windows, stdio: 'pipe',
    });
    const cli = new Cli(child, launch.signal);
    launch.children.add(cli.exit);
    void cli.exit.then(() => launch.children.delete(cli.exit));
    return cli;
  }

  private constructor(private child: ChildProcessWithoutNullStreams, signal: AbortSignal) {
    // readline preserves UTF-8 characters and partial JSON across pipe boundaries.
    this.lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
    child.stderr.setEncoding('utf8').on('data', text => { this.diagnostic = (this.diagnostic + text).slice(-4096); });
    child.stdin.on('error', () => this.forceStop()); // EPIPE if the CLI exits during a write
    child.on('error', () => child.stdout.push(null));
    const abort = () => {
      if (!this.interrupt) return this.forceStop();
      this.interrupt();
      this.deadline();
    };
    signal.addEventListener('abort', abort, { once: true });
    const { promise, resolve } = Promise.withResolvers<number | null>();
    this.exit = promise;
    child.once('close', code => {
      clearTimeout(this.timer);
      signal.removeEventListener('abort', abort);
      resolve(code);
    });
    if (!windows) child.once('exit', () => killTree(child));
  }

  send(message: unknown) {
    if (this.child.stdin.writable) this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  end() { this.child.stdin.end(); }

  private forceStop() { killTree(this.child); }

  private deadline() {
    this.timer ??= setTimeout(() => this.forceStop(), 1200).unref();
  }

  async close() {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.end();
      this.deadline();
    }
    await this.exit;
    clearTimeout(this.timer);
  }
}
