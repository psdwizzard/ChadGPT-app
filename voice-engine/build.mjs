// Build natively on each target. Only the cloning weights are private; public
// voices/tokenizer can also be supplied in CHAD_VOICE_MODEL_DIR for a local build.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { smoke } from './smoke.mjs';

const src = fileURLToPath(new URL('.', import.meta.url));
const resources = join(src, '..', 'resources');
const target = join(resources, 'voice');
const windows = process.platform === 'win32';
const runtime = windows ? 'x86_64-pc-windows-msvc' : 'aarch64-apple-darwin';
const pythonHash = windows ? '51ce1061f62891598a63d3adefd55d4e6381ac82f2d2dbc7fe352511789831da'
  : '608715a9847420a9928bdf8d2fb8138b85fdd688880a5f957c25513160597255';
const torch = windows
  ? 'https://download-r2.pytorch.org/whl/cpu/torch-2.10.0%2Bcpu-cp312-cp312-win_amd64.whl#sha256=21cb5436978ef47c823b7a813ff0f8c2892e266cfe0f1d944879b5fba81bf4e1'
  : 'https://files.pythonhosted.org/packages/d3/54/a2ba279afcca44bbd320d4e73675b282fcee3d81400ea1b53934efca6462/torch-2.10.0-2-cp312-none-macosx_11_0_arm64.whl#sha256=13ec4add8c3faaed8d13e0574f5cd4a323c11655546f91fbe6afa77b57423574';

function run(cwd, command, ...args) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status})`);
}

async function materialize(file, sha, local, url) {
  if (local) await copyFile(local, file);
  else {
    if (!url) throw new Error('CHAD_VOICE_MODEL_DIR needs the English cloning model.safetensors');
    const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
    await pipeline(res.body, createWriteStream(file));
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== sha) throw new Error(`Incorrect SHA-256 for ${file}`);
}

async function voices(dir, modelDir) {
  const local = (name, revision) => [name, join('languages', 'english', name),
    join('snapshots', revision, 'languages', 'english', name)].map(p => join(modelDir, p)).find(existsSync);
  const weights = 'model.safetensors';
  await materialize(join(dir, weights), 'bc96b82436c5ec00d3118ef3b01bc3358423e1766ecae3dca0aeea84789e7d74',
    local(weights, 'db04f0e653473e5c7333c69686ac92b7460b0c1d'));
  const base = 'https://huggingface.co/kyutai/pocket-tts-without-voice-cloning/resolve/';
  const tok = '00eac05ed3d16bdc3f6b5d598874019c34a89214';
  await materialize(join(dir, 'tokenizer.json'), 'f498428e1eafee50492f7be13dc9bfafcfc12e508cd0eb1b01c92ecd5d8c6687',
    local('tokenizer.json', tok), `${base}${tok}/languages/english/tokenizer.json`);
  const revision = 'a7056f505a4a8ca72d8b5fb1440071d6f1a35739';
  const starters = JSON.parse(await readFile(join(src, 'starters.json'), 'utf8'));
  await mkdir(join(dir, 'voices'));
  for (const [name, hash] of Object.entries(starters)) {
    const file = `embeddings/${name}.safetensors`;
    await materialize(join(dir, 'voices', `starter-${name}.safetensors`), hash,
      local(file, revision), `${base}${revision}/languages/english/${file}`);
  }
}

async function build() {
  if (!['darwin-arm64', 'win32-x64'].includes(`${process.platform}-${process.arch}`)) {
    throw new Error('Run on Apple silicon or Windows x64');
  }
  if (!process.env.CHAD_VOICE_MODEL_DIR) throw new Error('Set CHAD_VOICE_MODEL_DIR to the English cloning model folder');
  await mkdir(resources, { recursive: true });
  const dir = await mkdtemp(join(resources, '.voice-'));
  try {
    await voices(dir, resolve(process.env.CHAD_VOICE_MODEL_DIR));
    for (const file of ['server.py', 'normalize.py', 'CREDITS.md', 'LICENSE', 'starters.json']) {
      await copyFile(join(src, file), join(dir, file));
    }
    const archive = join(dir, 'runtime.tar.gz');
    await materialize(archive, pythonHash, null, `https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.12.16%2B20261215-${runtime}-install_only_stripped.tar.gz`);
    run(dir, windows ? 'tar.exe' : 'tar', '-xzf', archive);
    await rm(archive);
    const python = join(dir, 'python', windows ? 'python.exe' : 'bin/python3.12');
    const py = (...args) => run(dir, python, '-I', '-B', ...args);
    // Install the inference path only, not the HTTP/CLI, translation or training stacks.
    py('-m', 'pip', '--isolated', 'install', '--disable-pip-version-check', '--no-cache-dir', '--no-compile',
      '--only-binary=:all:', '--no-deps', torch, 'pocket-tts==4.0.1', 'numpy==2.3.5', 'scipy==1.16.3',
      'PyYAML==6.0.3', 'tokenizers==0.22.2', 'safetensors==0.7.0', 'num2words==0.5.14',
      'pydantic==2.12.5', 'pydantic-core==2.41.5', 'typing-extensions==4.15.0',
      'typing-inspection==0.4.2', 'annotated-types==0.7.0', 'packaging==25.0');
    py(join(src, 'prepare.py'), join(src, 'voices', 'bray.wav'));
    py(join(src, 'trim.py'));
    await smoke(dir);
    await rm(target, { recursive: true, force: true });
    await rename(dir, target);
    console.log(`Voice engine ready: ${target}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--smoke') await smoke(resolve(process.argv[3] || target));
  else await build();
}
