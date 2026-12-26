// Turn the icon art (art/chad/icon-source.png; icon-original.png is the first version, before ChatGPT became ChadGPT) into build/icon.png: a clean 1024² rounded
// square with the margin macOS expects. electron-builder makes the .icns and .ico from it.
// Run after changing the art: node scripts/make-icon.mjs [source] [output]
import sharp from 'sharp';

const [source = 'art/chad/icon-source.png', output = 'build/icon.png'] = process.argv.slice(2);
const SIDE = 896;
const { width } = await sharp(source).metadata();
// The art has its own rounded edge with white corners. Trim just inside it and cut a clean one.
const trim = Math.round(width * 0.006);
const mask = Buffer.from(`<svg width="${SIDE}" height="${SIDE}"><rect width="${SIDE}" height="${SIDE}" rx="212"/></svg>`);
const art = await sharp(source)
  .extract({ left: trim, top: trim, width: width - 2 * trim, height: width - 2 * trim })
  .resize(SIDE, SIDE)
  .ensureAlpha()
  .composite([{ input: mask, blend: 'dest-in' }])
  .png()
  .toBuffer();
await sharp(art).extend({ top: 64, bottom: 64, left: 64, right: 64, background: '#0000' }).png().toFile(output);
