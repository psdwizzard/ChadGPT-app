import { createHmac } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { imageSize } from 'image-size';
import { z } from 'zod';
import type { ModuleContext, StoryChange } from '../../core/contract';
import { newId } from '../../core/doc';
import { importImage } from '../../core/images';
import { createDoc, readSettings, saveDoc } from '../../core/project';

export class ClipError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

// Only text crosses the boundary. Never accept page HTML, Markdown or a remote image URL.
const clipSchema = z.object({
  story: z.string().length(64),
  title: z.string().trim().min(1).max(300),
  url: z.string().max(8192).url(),
  note: z.string().max(4000).optional(),
  text: z.string().trim().min(1).max(500_000).optional(),
  image: z.string().max(11_184_812).optional(),
}).strict().refine(c => !!c.text !== !!c.image);

function decodeImage(data: string) {
  try {
    const bytes = Buffer.from(data, 'base64');
    const { type, width, height } = imageSize(bytes);
    if (type === 'png' && width && height && width * height <= 16_000_000 && bytes.length <= 8 * 1024 ** 2) return bytes;
  } catch { /* Not an image. */ }
  throw new ClipError(400, 'Choose a smaller picture or try another one.');
}

function plain(text: string) {
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').replace(/\r\n?/g, '\n');
}

function markdown(text: string) {
  return plain(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\`*_{}[\]~|]/g, '\\$&')
    .replace(/^([ \t]*)([#=+-]|\d+[.)])/gm, (_, space, marker) => space + marker.slice(0, -1) + '\\' + marker.slice(-1));
}

// A popup must not silently switch destinations, even between stories with the same name.
const storyId = (root: string, token: string) => createHmac('sha256', token).update(root).digest('hex');

export async function destination(root: string | null, token: string) {
  return root ? { story: storyId(root, token), name: (await readSettings(root)).name } : { story: null };
}

export async function saveClip(ctx: ModuleContext, data: unknown, token: string, authorized: () => boolean) {
  const parsed = clipSchema.safeParse(data);
  if (!parsed.success) throw new ClipError(400, 'Check the title and try a shorter clip.');
  const clip = parsed.data;
  const source = new URL(clip.url);
  if (!['http:', 'https:'].includes(source.protocol) || source.username || source.password) {
    throw new ClipError(400, 'Only web pages can be saved.');
  }
  const url = source.href.replace(/[()]/g, c => c === '(' ? '%28' : '%29');
  const title = plain(clip.title).replace(/\s+/g, ' ').trim();
  const bytes = clip.image ? decodeImage(clip.image) : null;
  const date = new Date().toISOString().slice(0, 10);
  const body = [`[Source](${url}) · ${date}`];
  if (clip.note?.trim()) body.push(`**Note:** ${markdown(clip.note.trim())}`);
  if (clip.text) body.push(markdown(clip.text));
  if (!ctx.root()) throw new ClipError(409, 'Open a story in ChadGPT first.');
  return ctx.writeStory(async root => {
    if (!authorized()) throw new ClipError(401, 'Pair this browser again.');
    if (storyId(root, token) !== clip.story) throw new ClipError(409, 'The open story changed. Check where to save.');
    const paths = ['Research/_folder.md'];
    for (const folder of bytes ? ['Research', 'assets'] : ['Research']) {
      const dir = path.join(root, folder);
      await mkdir(dir, { recursive: true });
      if (!(await lstat(dir)).isDirectory()) throw new ClipError(409, `Check the ${folder} folder in your story.`);
    }
    if (bytes) {
      const image = await importImage(root, 'Research/clip.md', bytes, `clip-${newId()}.png`);
      body.push(`![Clipped image](${image.link})`);
      if (!image.reused) paths.push(image.assetPath);
    }
    // Prefix the filename to avoid Windows device names such as CON.
    const doc = await createDoc(root, 'Research', 'note', `Clip ${title}`, { title });
    await saveDoc(root, { ...doc, body: body.join('\n\n') });
    paths.unshift(doc.path);
    const change: StoryChange = { id: newId(), kind: 'clipped', path: doc.path, title, docType: doc.meta.type,
      summary: `Saved “${title}” to Research`, certainty: 'canon' };
    return { paths, change, value: { saved: true } };
  });
}
