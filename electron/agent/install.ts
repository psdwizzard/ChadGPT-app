import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';
import type { BrainId, ModuleContext } from '../../core/contract';
import { release, type Download } from './releases';

export const names = { chatgpt: 'ChatGPT', claude: 'Claude' };

export class Binaries {
  private readonly checked = new Map<string, number>();
  private readonly installing = new Map<BrainId, Promise<void>>();
  private readonly dir: string;

  constructor(private ctx: ModuleContext) {
    this.dir = path.join(ctx.dataDir, 'bin');
  }

  private async valid({ file, sha256 }: Download) {
    const full = path.join(this.dir, file);
    const info = await stat(full).catch(() => undefined);
    if (!info?.isFile()) return false;
    // Recheck on first use and whenever the file changes, not on every turn.
    if (this.checked.get(full) !== info.ctimeMs) {
      const hash = createHash('sha256');
      await pipeline(createReadStream(full), hash);
      if (hash.digest('hex') !== sha256) return false;
      this.checked.set(full, info.ctimeMs);
    }
    return true;
  }

  /** The CLI, if the writer installed it. Fetches a helper file that is missing beside it, as after an update. */
  async find(id: BrainId, signal: AbortSignal) {
    const build = release(id);
    if (!build || !await this.valid(build.files[0])) return;
    for (const file of build.files.slice(1)) {
      if (!await this.valid(file)) await this.install(id, signal);
    }
    return { file: path.join(this.dir, build.files[0].file), version: build.version };
  }

  install(id: BrainId, signal: AbortSignal) {
    let pending = this.installing.get(id);
    if (!pending) {
      pending = this.download(id, signal).finally(() => this.installing.delete(id));
      this.installing.set(id, pending);
    }
    return pending;
  }

  private async download(id: BrainId, signal: AbortSignal) {
    const build = release(id);
    if (!build) throw new Error('This computer isn’t supported yet.');
    const missing = [];
    for (const file of build.files) if (!await this.valid(file)) missing.push(file);
    const report = (progress: number, label = `Downloading ${names[id]}`) =>
      this.ctx.emit({ type: 'install', target: id, progress, label });
    try {
      for (const [i, file] of missing.entries()) {
        await this.fetch(file, signal, (part) => report((i + part * 0.98) / missing.length));
      }
      if (missing.length) report(1, `${names[id]} is ready`);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOSPC') throw new Error('Free up some space and try again.');
      throw new Error(`Couldn’t install ${names[id]}. Check your connection and try again.`);
    }
  }

  private async fetch(item: Download, signal: AbortSignal, progress: (part: number) => void) {
    const file = path.join(this.dir, item.file);
    const temp = `${file}.${randomUUID()}.part`;
    progress(0);
    try {
      await mkdir(this.dir, { recursive: true });
      const stop = AbortSignal.any([signal, AbortSignal.timeout(20 * 60_000)]);
      const response = await fetch(item.url, { signal: stop });
      const body = response.body;
      if (!response.ok || !body) throw new Error('Download failed');
      const total = Number(response.headers.get('content-length'));
      const hash = createHash('sha256');
      let bytes = 0, percent = 0, size = 0;
      async function* download() {
        for await (const chunk of body!) {
          bytes += chunk.byteLength;
          const next = Math.min(100, Math.floor(bytes * 100 / total));
          if (total && next > percent) progress((percent = next) / 100);
          yield chunk;
        }
      }
      await pipeline(download(), createZstdDecompress(), async function* (source) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > 512 * 1024 * 1024) throw new Error('Unexpected download size');
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(temp, { flags: 'wx', mode: 0o600 }), { signal: stop });
      if (hash.digest('hex') !== item.sha256) throw new Error('Invalid download');
      await chmod(temp, 0o700);
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }
}
