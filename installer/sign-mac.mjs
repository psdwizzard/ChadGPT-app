import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';

// osx-sign walks Contents recursively, deepest first, but counts *all* binary
// data as code. Don't codesign model tensors, audio, bytecode or static archives.
// Match native libraries by magic, not extension or executable permission bits.
const machO = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, // Thin, either byte order
  0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca, // Universal
]);

export function isVoiceCode(file) {
  const stat = lstatSync(file);
  if (stat.isSymbolicLink()) return false; // Sign the real file, not every Python alias.
  if (stat.isDirectory()) return file.endsWith('.framework') || file.endsWith('.app');
  const fd = openSync(file, 'r');
  try {
    const header = Buffer.allocUnsafe(4);
    return readSync(fd, header) === 4 && machO.has(header.readUInt32BE());
  } finally {
    closeSync(fd);
  }
}

export async function signMac(options) {
  if (!options.identity) throw new Error('A Developer ID Application certificate is required for signing.');
  const { signAsync } = await import('@electron/osx-sign');
  const voice = path.join(options.app, 'Contents', 'Resources', 'voice') + path.sep;
  const entitlements = path.resolve('build', 'entitlements.voice.plist');
  await signAsync({
    ...options,
    ignore: file => file.startsWith(voice) ? !isVoiceCode(file) : options.ignore(file),
    optionsForFile: file => file.startsWith(voice)
      ? { entitlements, hardenedRuntime: true }
      : options.optionsForFile(file),
  });
}
