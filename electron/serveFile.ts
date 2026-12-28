import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

const types: Record<string, string> = {
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', flac: 'audio/flac',
};

/** One part of a file. Players ask for parts, and without them a video can't be skipped through. */
export async function servePart(file: string, range: string) {
  const size = (await fs.stat(file).catch(() => undefined))?.size;
  if (size === undefined) return new Response('Not found', { status: 404 });
  const [, from, to] = range.match(/^bytes=(\d*)-(\d*)$/) ?? [];
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  if (!(from || to) || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  return new Response(Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream, {
    status: 206,
    headers: {
      'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1),
      'Content-Type': types[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream',
    },
  });
}
