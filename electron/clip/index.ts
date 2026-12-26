import { randomBytes, randomInt } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ClipperApi, Module, ModuleContext } from '../../core/contract';
import { ClipError, destination, saveClip } from './save';

const port = 47615;
const key = 'clipper';
const newCode = () => randomInt(100_000_000).toString().padStart(8, '0');

async function readBody(req: IncomingMessage, limit: number) {
  if (req.headers['content-type'] !== 'application/json') throw new ClipError(415, 'Send a clip from the browser.');
  const size = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(size) || size <= 0 || size > limit) throw new ClipError(413, 'Try a smaller clip.');
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
  catch { throw new ClipError(400, 'Could not read this clip.'); }
}

export function createClipModule(ctx: ModuleContext): Module<ClipperApi> {
  let code = newCode();
  let pairing = ctx.secrets.get(key);
  let attempts = 0;
  let windowStart = 0;
  let closed = false;

  async function handle(req: IncomingMessage) {
    const origin = req.headers.origin;
    if (req.headers.host !== `127.0.0.1:${port}` || !origin || !/^chrome-extension:\/\/[a-p]{32}$/.test(origin) || req.method !== 'POST') {
      throw new ClipError(403, 'Use the ChadGPT extension.');
    }
    if (req.url === '/pair') {
      const input = await readBody(req, 256);
      if (Date.now() - windowStart >= 60_000) { attempts = 0; windowStart = Date.now(); }
      if (++attempts > 6) throw new ClipError(429, 'Wait a minute before trying again.');
      if (closed || pairing || input?.code !== code) throw new ClipError(403, 'Check the code in ChadGPT or reset pairing.');
      const token = randomBytes(32).toString('hex');
      ctx.secrets.set(key, `${origin}:${token}`);
      pairing = `${origin}:${token}`;
      code = newCode();
      return { token };
    }
    const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
    const authorized = () => !closed && pairing === `${origin}:${token}`;
    if (!token || !authorized()) throw new ClipError(401, 'Pair this browser with ChadGPT.');
    if (req.url === '/status') {
      await readBody(req, 256);
      return destination(ctx.root(), token);
    }
    if (req.url !== '/clip') throw new ClipError(404, 'Unknown request.');
    return saveClip(ctx, await readBody(req, 12 * 1024 ** 2), token, authorized);
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 5000 }, async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try { res.end(JSON.stringify(await handle(req))); }
    catch (err) {
      res.statusCode = err instanceof ClipError ? err.status : 500;
      res.setHeader('Connection', 'close');
      res.end(JSON.stringify({ error: err instanceof ClipError ? err.message : 'Check the story in ChadGPT and try again.' }));
    }
  });
  server.maxConnections = 12;
  // A second app instance or another program may already own the fixed port.
  const { promise: ready, resolve } = Promise.withResolvers<void>();
  server.once('error', () => resolve());
  server.listen(port, '127.0.0.1', resolve);
  async function clipperStatus() {
    await ready;
    return { port, running: server.listening, paired: !!pairing, pairingCode: pairing ? '' : code };
  }
  return {
    api: {
      clipperStatus,
      async resetClipperPairing() {
        ctx.secrets.set(key, null);
        pairing = undefined;
        code = newCode();
        attempts = 0;
        return clipperStatus();
      },
      async revealExtension() {
        let folder = path.join(ctx.resourcesDir, 'clipper');
        try { await access(path.join(folder, 'manifest.json')); }
        catch { folder = path.join(ctx.resourcesDir, '..', 'clipper'); }
        await access(path.join(folder, 'manifest.json'));
        await ctx.openExternal(pathToFileURL(folder).href);
      },
    },
    async dispose() {
      closed = true;
      await ready;
      if (!server.listening) return;
      const stopped = Promise.withResolvers<void>();
      server.close(() => stopped.resolve());
      server.closeAllConnections();
      await stopped.promise;
    },
  };
}
