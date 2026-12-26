// Turn Chad's cut-out clips (ProRes 4444 with alpha, one per mood) into the sprite sheets
// ChadAvatar plays: node art/chad/build-sheets.mjs <folder with idle.mov, talking.mov, …>
// Needs ffmpeg. The cut-outs are large and not in git; the source clips are in art/chad/clips.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const MOODS = ['idle', 'talking', 'thinking', 'flexing', 'celebrating'];
const FPS = 12;
const SIZE = 320;
const COLS = 8;
const src = process.argv[2];
if (!src) throw new Error('usage: build-sheets.mjs <folder of .mov cut-outs>');
const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public/chad');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chad-sheets-'));

try {
  const frames = {};
  const box = { l: Infinity, t: Infinity, r: 0, b: 0 };
  for (const mood of MOODS) {
    const dir = path.join(tmp, mood);
    fs.mkdirSync(dir);
    execFileSync('ffmpeg', ['-v', 'error', '-i', path.join(src, `${mood}.mov`), '-vf', `fps=${FPS}`, '-pix_fmt', 'rgba', path.join(dir, '%03d.png')]);
    // The last frame repeats the first; dropping it keeps the loop from pausing.
    frames[mood] = fs.readdirSync(dir).sort().slice(0, -1).map((f) => path.join(dir, f));
    for (const f of frames[mood]) {
      const { data, info } = await sharp(f).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      for (let y = 0; y < info.height; y++)
        for (let x = 0; x < info.width; x++)
          if (data[(y * info.width + x) * 4 + 3] > 24) {
            if (x < box.l) box.l = x;
            if (x > box.r) box.r = x;
            if (y < box.t) box.t = y;
            if (y > box.b) box.b = y;
          }
    }
  }
  // One square crop for every mood, so he never jumps when the mood changes.
  const { width: W, height: H } = await sharp(frames.idle[0]).metadata();
  const side = Math.min(W, H, Math.max(box.r - box.l, box.b - box.t) + 16);
  const clamp = (v, max) => Math.max(0, Math.min(max, Math.round(v)));
  const crop = { left: clamp((box.l + box.r - side) / 2, W - side), top: clamp((box.t + box.b - side) / 2, H - side), width: side, height: side };

  fs.mkdirSync(out, { recursive: true });
  const cell = (f) => sharp(f).extract(crop).resize(SIZE, SIZE).png().toBuffer();
  const clips = {};
  for (const mood of MOODS) {
    const cells = await Promise.all(frames[mood].map(cell));
    await sharp({ create: { width: COLS * SIZE, height: Math.ceil(cells.length / COLS) * SIZE, channels: 4, background: '#0000' } })
      .composite(cells.map((input, i) => ({ input, left: (i % COLS) * SIZE, top: Math.floor(i / COLS) * SIZE })))
      .webp({ quality: 82, alphaQuality: 90 })
      .toFile(path.join(out, `${mood}.webp`));
    clips[mood] = { src: `${mood}.webp`, frames: cells.length, cols: COLS };
  }
  await sharp(await cell(frames.idle[0])).webp({ quality: 90 }).toFile(path.join(out, 'chad-still.webp'));
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ fps: FPS, size: SIZE, still: 'chad-still.webp', clips }, null, 2) + '\n');
  console.log(JSON.stringify({ box, crop }));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
