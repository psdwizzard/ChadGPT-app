import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ulid } from 'ulid';
import type { ModuleContext, StoryChange, ToolCallContext } from '../../core/contract';
import { isObject, payloads } from './result';

const BACKUP_LIMIT = 95 * 1024 * 1024;
const extensions: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif',
  'image/bmp': 'bmp', 'image/tiff': 'tiff', 'image/heic': 'heic', 'video/mp4': 'mp4', 'video/webm': 'webm',
  'video/quicktime': 'mov', 'video/x-matroska': 'mkv', 'video/x-msvideo': 'avi', 'video/ogg': 'ogv',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg',
  'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/flac': 'flac', 'audio/webm': 'weba', 'audio/opus': 'opus',
};

type Media = { url: string; mime?: string } | { data: string; mime: string };

function* outputs(value: unknown, key = '', mime?: string): Generator<Media> {
  if (Array.isArray(value)) {
    for (const item of value) yield* outputs(item, key);
  } else if (isObject(value)) {
    const type = value.content_type ?? value.mime_type ?? value.mimeType;
    for (const [field, child] of Object.entries(value)) {
      // Recipes echo model inputs. Never save those, or follow a queue or player link.
      if (['recipe', 'input', 'inputs', 'next_action', 'next_steps', 'preview', 'thumbnail'].includes(field)) continue;
      yield* outputs(child, field, typeof type === 'string' ? type : undefined);
    }
  } else if (typeof value === 'string' && /^https?:\/\//i.test(value) &&
      /^(?:url|file_url|output_url|(?:image|audio|video|media|output)s?(?:_url)?|result)?$/.test(key)) {
    yield { url: value, mime };
  }
}

function* mediaFiles(result: CallToolResult): Generator<Media> {
  const seen = new Set<string>();
  for (const data of payloads(result)) {
    for (const media of outputs(data)) {
      if ('url' in media && !seen.has(media.url)) {
        seen.add(media.url);
        yield media;
      }
    }
  }
  for (const block of result.content) {
    if (block.type === 'image' || block.type === 'audio') yield { data: block.data, mime: block.mimeType };
  }
}

export function isFalFile(address: string) {
  const url = new URL(address);
  return url.protocol === 'https:' && !url.port && /(^|\.)fal\.media$/.test(url.hostname);
}

async function download(media: Media, file: string, signal: AbortSignal) {
  let mime = media.mime;
  let body: AsyncIterable<Uint8Array> | Uint8Array[];
  if ('url' in media) {
    // Tool results can contain model-generated URLs. Never fetch arbitrary hosts or forward OAuth.
    if (!isFalFile(media.url)) throw new Error('Not a fal file.');
    const url = new URL(media.url);
    const response = await fetch(url, { signal, redirect: 'error' });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error('Download failed.');
    }
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (type && type !== 'application/octet-stream') mime = type;
    if (!mime || mime === 'application/octet-stream') {
      const ext = path.posix.extname(url.pathname).slice(1).toLowerCase();
      mime = Object.keys(extensions).find(key => extensions[key] === (ext === 'jpeg' ? 'jpg' : ext));
    }
    if (!mime || !Object.hasOwn(extensions, mime)) {
      await response.body.cancel();
      throw new Error('Unsupported file type.');
    }
    body = response.body;
  } else {
    if (!mime || !Object.hasOwn(extensions, mime)) throw new Error('Unsupported file type.');
    body = [Buffer.from(media.data, 'base64')];
  }
  const hash = createHash('sha256');
  let bytes = 0;
  await pipeline(async function* () {
    for await (const chunk of body) {
      hash.update(chunk);
      bytes += chunk.length;
      yield chunk;
    }
  }, createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
  if (!bytes) throw new Error('The file was empty.');
  return { name: `fal-${hash.digest('hex')}.${extensions[mime]}`, kind: mime.split('/')[0], large: bytes > BACKUP_LIMIT };
}

async function store(ctx: ModuleContext, root: string, turn: ToolCallContext, signal: AbortSignal, media: Media) {
  // Download outside the editor lock. Only the final, complete file enters the story.
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'chad-fal-'));
  const file = path.join(temp, 'download');
  try {
    const { name, kind, large } = await download(media, file, AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]));
    const dir = large ? '.gitscribe/cache/media' : 'assets';
    const rel = `${dir}/${name}`;
    const summary = `Saved ${kind}${large ? ' on this computer only. This file is not backed up.' : '.'}`;
    const change = await ctx.writeStory<StoryChange | undefined>(async current => {
      signal.throwIfAborted();
      if (current !== root) throw new Error('The open story changed.');
      let folder = current;
      for (const part of dir.split('/')) {
        folder = path.join(folder, part);
        await fs.mkdir(folder, { recursive: true });
        if (!(await fs.lstat(folder)).isDirectory()) throw new Error('Unsafe media folder.');
      }
      signal.throwIfAborted();
      const dest = path.join(folder, name);
      try {
        await fs.copyFile(file, dest, constants.COPYFILE_EXCL);
      } catch (error) {
        // A later result read or gallery can contain the same output. No second copy or Undo.
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await fs.lstat(dest)).isFile()) throw error;
        return { paths: [], value: undefined };
      }
      const added: StoryChange = {
        id: ulid(), kind: 'media', path: rel, title: `fal ${kind}`, docType: kind, summary, certainty: 'idea',
      };
      return { paths: [rel], change: added, value: added };
    });
    if (change) turn.addChange(change);
    return `${rel} — ${summary}`;
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

export async function saveMedia(ctx: ModuleContext, root: string, turn: ToolCallContext, signal: AbortSignal, result: CallToolResult) {
  const notes: string[] = [];
  for (const media of mediaFiles(result)) {
    signal.throwIfAborted();
    try {
      notes.push(await store(ctx, root, turn, signal, media));
    } catch {
      signal.throwIfAborted();
      // The generation succeeded. Keep its handles in the successful tool reply, not a retryable tool error.
      notes.push('fal finished, but the file could not be saved. Download the existing result again. Never run or submit the model again for this file.');
    }
  }
  return notes;
}
