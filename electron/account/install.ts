import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import JSZip from 'jszip';

// gh_2.108.0_checksums.txt pins ZIPs. Also pin the extracted files for subsequent launches.
const version = '2.108.0';
const releases = {
  'darwin-arm64': {
    platform: 'macOS_arm64',
    archive: '1d64e18a3b08c9c22109179b4c7e71efee59851afdcf36a67f0dbedbb77dc509',
    binary: 'c4e10bba44aa5b8cc93233174b03479b85c9bb312c415d9757bac1dfbc51ad70',
  },
  'darwin-x64': {
    platform: 'macOS_amd64',
    archive: '6cbee34b495083414c5d24539741b1cd0628ac96f8ee1007ca205f1a4a3f50c4',
    binary: 'd5c3af438b5d64bb440b6c170f27b5d7c9e8bdec9d0528fa6124e35de6c42d19',
  },
  'win32-x64': {
    platform: 'windows_amd64',
    archive: 'fbf16c540c4c167fd0b55da15e52cd62ee47a36bdb54e3092583699eff301ef7',
    binary: '0f91a3524706cd8dd4842ba269d972952683e5380dbf73c86330195e7a6e8cab',
  },
};

async function digest(file: string) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

export async function installGh(dataDir: string, signal: AbortSignal) {
  const build = releases[`${process.platform}-${process.arch}` as keyof typeof releases];
  if (!build) throw new Error('GitHub backup isn’t available on this computer yet.');
  const windows = process.platform === 'win32';
  const file = path.join(dataDir, 'bin', `gh-${version}${windows ? '.exe' : ''}`);
  if (await digest(file).catch(() => '') === build.binary) return file;
  const tmp = `${file}.${randomUUID()}.part`;
  const name = `gh_${version}_${build.platform}`;
  try {
    await mkdir(path.dirname(file), { recursive: true });
    const response = await fetch(`https://github.com/cli/cli/releases/download/v${version}/${name}.zip`, { signal });
    if (!response.ok) throw new Error('Download failed');
    const data = await response.arrayBuffer();
    if (createHash('sha256').update(new Uint8Array(data)).digest('hex') !== build.archive) throw new Error('Invalid download');
    const zip = await JSZip.loadAsync(data);
    const entry = zip.file(windows ? 'bin/gh.exe' : `${name}/bin/gh`);
    if (!entry) throw new Error('Missing executable');
    await pipeline(entry.nodeStream(), createWriteStream(tmp, { flags: 'wx', mode: 0o700 }), { signal });
    if (await digest(tmp) !== build.binary) throw new Error('Invalid executable');
    await rename(tmp, file);
    return file;
  } catch {
    throw new Error('Couldn’t install GitHub. Check your connection and try again.');
  } finally {
    await rm(tmp, { force: true });
  }
}
