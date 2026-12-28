import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type * as ChildProcess from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_PREFS, type AccountApi, type Module, type ModuleContext } from '../core/contract';
import git from 'isomorphic-git';
import { GitHub } from '../core/github';
import { readBinder, readDoc, readSettings } from '../core/project';
import { connection, syncProject } from '../core/sync';
import { createAccountModule } from '../electron/account';
import * as installer from '../electron/account/install';

// Run the same fake CLI on Windows and Mac without a shell or file associations.
vi.mock('node:child_process', async importOriginal => {
  const cp = await importOriginal<typeof ChildProcess>();
  return { ...cp, spawn: (file: string, args: string[], options: ChildProcess.SpawnOptions) => file.endsWith('.cjs')
    ? cp.spawn(process.execPath, [file, ...args], options) : cp.spawn(file, args, options) };
});

let dataDir: string;
let account: Module<AccountApi>;
let root: string | null;
let projects: { root: string }[];
const open = vi.fn(async (_url: string) => {});
const secrets = new Map<string, string>();
const http = vi.fn<typeof fetch>();

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'account-test-'));
  root = null;
  projects = [];
  secrets.clear();
  open.mockClear();
  vi.stubGlobal('fetch', http.mockReset());
  // Never look at the GitHub login of whoever runs the tests.
  vi.stubEnv('GH_CONFIG_DIR', path.join(dataDir, 'owner-gh'));
  let prefs = { ...DEFAULT_PREFS };
  const ctx: ModuleContext = {
    dataDir, resourcesDir: dataDir, root: () => root, emit() {}, openExternal: open,
    secrets: { get: key => secrets.get(key), set: (key, value) => value ? secrets.set(key, value) : secrets.delete(key) },
    prefs: { get: () => prefs, set: patch => prefs = { ...prefs, ...patch } },
    gitLocked: fn => fn(), writeStory: async () => { throw new Error('No open story to edit'); },
  };
  account = createAccountModule(ctx, { documentsDir: dataDir, projects: async () => projects, openStory: async dir => { root = dir; } });
});

afterEach(async () => {
  await account.dispose();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await fs.rm(dataDir, { recursive: true, force: true });
});

async function fakeGh(mode: 'success' | 'failed' | 'hang' | 'no-code' | 'token-error', copied = true) {
  const file = path.join(dataDir, 'gh.cjs');
  vi.stubEnv('GH_TOKEN', 'inherited');
  vi.stubEnv('GITHUB_TOKEN', 'inherited');
  vi.spyOn(installer, 'installGh').mockResolvedValue(file);
  await fs.writeFile(file, `
    const fs = require('node:fs');
    const path = require('node:path');
    const env = process.env;
    const dir = env.GH_CONFIG_DIR;
    const mode = '${mode}';
    if (env.GH_TOKEN || env.GITHUB_TOKEN || !env.GH_BROWSER || env.GH_PROMPT_DISABLED !== '1' || !dir) process.exit(2);
    const args = process.argv.slice(2).join(' ');
    if (args === 'auth login --hostname github.com --git-protocol https --web --insecure-storage --scopes repo --skip-ssh-key --no-expiring') {
      fs.writeFileSync(path.join(__dirname, 'dir'), dir);
      fs.writeFileSync(path.join(dir, 'credential'), 'fake-token');
      if (mode === 'no-code') process.exit(1);
      process.stderr.write(${copied} ? '! One-time code (ABCD-' : '! First copy your one-time code: ABCD-');
      setImmediate(() => {
        process.stderr.write((${copied} ? '1234) copied to clipboard' : '1234') + '\\nOpen this URL to continue in your web browser: https://github.com/login/device\\n');
        if (mode === 'hang') fs.watch(dir, () => {});
        if (mode === 'failed') process.exitCode = 1;
        if (mode === 'success') process.stderr.write('Logged in as novelist\\n');
      });
    } else if (args === 'auth token --hostname github.com') {
      console.log(fs.readFileSync(path.join(dir, 'token'), 'utf8'));
    } else if (args === 'auth token') {
      console.log(fs.readFileSync(path.join(dir, 'credential'), 'utf8'));
      if (mode === 'token-error') process.exitCode = 1;
    } else process.exit(3);
  `);
}

async function expectClean() {
  const dir = await fs.readFile(path.join(dataDir, 'dir'), 'utf8');
  await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
}

it.each([true, false])('shows the short code first, signs in privately and forgets only our copy (gh copied it: %s)', async copied => {
  await fakeGh('success', copied);
  const { api } = account;
  expect(await api.githubStatus()).toEqual({ configured: true, signedIn: false });
  expect(await api.startGitHubSignIn()).toEqual({ userCode: 'ABCD-1234', verificationUrl: 'https://github.com/login/device', expiresAt: expect.any(Number) });
  expect(open).not.toHaveBeenCalled();
  expect(await api.finishGitHubSignIn()).toEqual({ configured: true, signedIn: true, login: 'novelist' });
  expect(open).toHaveBeenCalledWith('https://github.com/login/device');
  expect(secrets.get('github')).toBe('fake-token');
  await expectClean();
  http.mockResolvedValueOnce(Response.json({ login: 'novelist' }));
  expect((await api.githubStatus()).login).toBe('novelist');
  await api.signOutGitHub();
  expect(secrets.has('github')).toBe(false);
  expect(http).toHaveBeenCalledTimes(1);
});

it('reuses a login the computer already has, and keeps it only if GitHub accepts it', async () => {
  await fakeGh('success');
  const dir = path.join(dataDir, 'owner-gh');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'hosts.yml'), 'github.com:\n    users:\n        owner:\n    user: owner\n');
  await fs.writeFile(path.join(dir, 'token'), 'owner-token');
  const before = await fs.readdir(dir);
  const { api } = account;
  expect(await api.githubStatus()).toEqual({ configured: true, signedIn: false, existing: 'owner' });
  http.mockResolvedValueOnce(new Response('', { status: 401 }));
  await expect(api.useExistingGitHub()).rejects.toThrow('Sign in');
  expect(secrets.size).toBe(0);
  http.mockResolvedValueOnce(Response.json({ login: 'owner' }));
  expect(await api.useExistingGitHub()).toEqual({ configured: true, signedIn: true, login: 'owner' });
  expect(secrets.get('github')).toBe('owner-token');
  expect(await fs.readdir(dir)).toEqual(before);
});

it.each(['no-code', 'failed', 'token-error'] as const)('cleans up after %s without exposing output', async mode => {
  await fakeGh(mode);
  const result = account.api.startGitHubSignIn().then(() => account.api.finishGitHubSignIn());
  await expect(result).rejects.toThrow('GitHub didn’t finish');
  expect(secrets.size).toBe(0);
  await expectClean();
});

it.each(['cancel', 'quit', 'timeout'])('stops gh and deletes its files on %s', async mode => {
  await fakeGh('hang');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await account.api.startGitHubSignIn();
  const result = expect(account.api.finishGitHubSignIn()).rejects.toThrow(/cancelled|timed out/);
  if (mode === 'quit') await account.dispose();
  if (mode === 'cancel') await account.api.signOutGitHub();
  if (mode === 'timeout') vi.advanceTimersByTime(15 * 60_000);
  await result;
  await expectClean();
  expect(secrets.size).toBe(0);
});

it.runIf(['darwin', 'win32'].includes(process.platform))('rejects damaged downloads before installation', async () => {
  http.mockResolvedValueOnce(new Response('not a GitHub release'));
  await expect(account.api.startGitHubSignIn()).rejects.toThrow('install GitHub');
  expect(await fs.readdir(path.join(dataDir, 'bin'))).toEqual([]);
});

it('reserves fresh folders, preserves other files and opens a blank chapter', async () => {
  const parent = path.join(dataDir, 'ChadGPT');
  await fs.mkdir(path.join(parent, 'Fog'), { recursive: true });
  const original = path.join(parent, 'Fog', 'gitscribe.json');
  await fs.writeFile(original, 'other book');
  const { api } = account;
  const stories = await Promise.all([api.createStory('Fog'), api.createStory('Fog')]);
  expect(stories.map(s => path.basename(s.root)).sort()).toEqual(['Fog (2)', 'Fog (3)']);
  expect(await fs.readFile(original, 'utf8')).toBe('other book');
  expect(stories.some(s => s.root === root)).toBe(true);
  const fresh = await api.createStory('../CON: A Winter / Tale');
  expect(path.dirname(fresh.root)).toBe(parent);
  expect((await readSettings(fresh.root)).name).toBe('../CON: A Winter / Tale');
  const manuscript = (await readBinder(fresh.root, 'Manuscript')).children!;
  expect(manuscript.map(d => d.title)).toEqual(['Chapter 1']);
  expect((await readDoc(fresh.root, manuscript[0].path)).body.trim()).toBe('');
  expect(path.basename((await api.createStory('nul.txt')).root)).toBe('_nul.txt');
  await expect(api.createStory('  ')).rejects.toThrow('title');
  await api.setPrefs({ brain: 'claude' });
  expect(await api.getPrefs()).toEqual({ ...DEFAULT_PREFS, brain: 'claude' });
});

it('only points sync at a confirmed private GitHub backup', async () => {
  const { api } = account;
  const { root } = await api.createStory('Blue Sky');
  secrets.set('github', 'fake-token');
  const url = 'https://github.com/novelist/Blue-Sky.git';
  for (const response of [{ private: false, clone_url: url }, { private: true, clone_url: 'https://other.test/x.git' }]) {
    http.mockResolvedValueOnce(Response.json(response));
    await expect(api.createStoryRepo('Blue Sky')).rejects.toThrow('private backup');
    expect((await connection(root)).remote).toBeUndefined();
  }
  http.mockResolvedValueOnce(Response.json({ private: true, clone_url: url }));
  const result = await api.createStoryRepo('Blue Sky');
  expect(http).toHaveBeenLastCalledWith('https://api.github.com/user/repos', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ name: 'Blue-Sky', private: true, auto_init: false }),
    headers: expect.objectContaining({ Authorization: 'Bearer fake-token' }),
  }));
  expect(result.url).toBe(url);
  expect(await connection(root)).toEqual({ remote: url, target: { branch: 'main', folder: '', pullRequest: false } });
  await expect(api.createStoryRepo('Other')).rejects.toThrow('already');
});

/** A repository on GitHub, as its files. Only the network is replaced: commits and merges are real. */
function remote(files: Record<string, string>) {
  const blobs = new Map<string, Buffer>();
  vi.spyOn(GitHub.prototype, 'read').mockImplementation(async () => {
    const tree = new Map<string, string>();
    for (const [name, text] of Object.entries(files)) {
      const { oid } = await git.hashBlob({ object: Buffer.from(text) });
      tree.set(name, oid);
      blobs.set(oid, Buffer.from(text));
    }
    return { head: 'abc', files: tree };
  });
  vi.spyOn(GitHub.prototype, 'blob').mockImplementation(async oid => blobs.get(oid)!);
  vi.spyOn(GitHub.prototype, 'publish').mockImplementation(async (_branch, _head, changes) => {
    for (const [name, bytes] of changes) {
      if (bytes) files[name] = Buffer.from(bytes).toString();
      else delete files[name];
    }
    return 'published';
  });
  return files;
}

it('lists what can be written in, and tells stories from empty and unrelated repositories', async () => {
  await expect(account.api.githubStories()).rejects.toThrow('Sign in');
  secrets.set('github', 'fake-token');
  const repo = (name: string, entries: string[] | null, more = {}) => ({ nameWithOwner: name, pushedAt: '2026-01-02T00:00:00Z', isArchived: false, viewerPermission: 'ADMIN',
    defaultBranchRef: entries && { name: 'master', target: { tree: { entries: entries.map(entry => ({ name: entry })) } } }, ...more });
  const page = (nodes: unknown[], endCursor: string | null) => Response.json({ data: { viewer: { repositories: { nodes, pageInfo: { hasNextPage: !!endCursor, endCursor } } } } });
  http.mockResolvedValueOnce(page([repo('me/app-made', ['gitscribe.json', 'Manuscript']), repo('me/by-hand', ['Manuscript', 'art']), null,
    repo('me/old', ['Manuscript'], { isArchived: true }), repo('them/read-only', ['Manuscript'], { viewerPermission: 'READ' })], 'next'));
  http.mockResolvedValueOnce(page([repo('me/blank', null), repo('me/readme', ['README.md', 'LICENSE']), repo('me/code', ['README.md', 'src'])], null));
  expect((await account.api.githubStories()).map(s => [s.repo, s.kind, s.branch])).toEqual([
    ['me/app-made', 'story', 'master'], ['me/by-hand', 'story', 'master'], ['me/blank', 'empty', 'main'], ['me/readme', 'empty', 'master'], ['me/code', 'other', 'master'],
  ]);
  expect(JSON.parse(http.mock.calls[1][1]!.body as string).variables).toEqual({ after: 'next' });
});

it('finds the repository behind a pasted link, and says why one cannot be used', async () => {
  await expect(account.api.githubStory('https://github.com/me/story')).rejects.toThrow('Sign in');
  secrets.set('github', 'fake-token');
  const answer = (viewerPermission: string | null) => Response.json({ data: { repository: viewerPermission && { nameWithOwner: 'Me/my.story', pushedAt: null, isArchived: false, viewerPermission,
    defaultBranchRef: { name: 'master', target: { tree: { entries: [{ name: 'Manuscript' }] } } } } } });
  for (const link of ['https://github.com/me/my.story', ' https://github.com/me/my.story.git ', 'github.com/me/my.story/', 'https://www.github.com/me/my.story/tree/master/Manuscript?tab=1',
    'git@github.com:me/my.story.git', 'ssh://git@github.com/me/my.story.git']) {
    http.mockResolvedValueOnce(answer('WRITE'));
    expect(await account.api.githubStory(link)).toMatchObject({ repo: 'Me/my.story', branch: 'master', kind: 'story' });
    expect(JSON.parse(http.mock.lastCall![1]!.body as string).variables).toEqual({ owner: 'me', name: 'my.story' });
  }
  http.mockResolvedValueOnce(answer('READ'));
  await expect(account.api.githubStory('https://github.com/me/my.story')).rejects.toThrow('not save');
  http.mockResolvedValueOnce(answer(null));
  await expect(account.api.githubStory('https://github.com/me/my.story')).rejects.toThrow('invite');
  const calls = http.mock.calls.length;
  for (const link of ['', 'my story', 'https://gitlab.com/me/story', 'https://github.com/me', 'https://evil.com/github.com/me/story']) {
    await expect(account.api.githubStory(link)).rejects.toThrow('Paste a link');
  }
  expect(http).toHaveBeenCalledTimes(calls);
});

it('opens a story laid out by hand, gives its pages lasting ids, and syncs back without losing anything', async () => {
  const files = remote({ 'README.md': 'Mine', '.gitignore': 'drafts/', 'Manuscript/01 The Storm.md': 'Rain fell.', 'Characters/Ada.md': 'A sailor.', 'World/Locations/Quay.md': '# The quay', 'art/map.txt': 'x' });
  const { root: dir } = await account.api.openGitHubStory({ repo: 'me/By-Hand', branch: 'master' });
  expect(root).toBe(dir);
  expect(path.relative(dataDir, dir)).toBe(path.join('ChadGPT', 'By-Hand'));
  expect((await readSettings(dir)).name).toBe('By-Hand');
  const chapter = await readDoc(dir, 'Manuscript/01 The Storm.md');
  expect(chapter).toMatchObject({ body: 'Rain fell.\n', meta: { type: 'text', title: '01 The Storm' } });
  expect((await readDoc(dir, 'Manuscript/01 The Storm.md')).meta.id).toBe(chapter.meta.id);
  expect((await readDoc(dir, 'Characters/Ada.md')).meta.type).toBe('character');
  expect((await readDoc(dir, 'World/Locations/Quay.md')).meta.type).toBe('location');
  expect(await fs.readFile(path.join(dir, '.gitignore'), 'utf8')).toMatch(/^drafts\/\n.*\.gitscribe\/cache/s);
  files['Manuscript/02 Calm.md'] = 'Written elsewhere.';
  const synced = await syncProject(dir, { name: 'W', email: 'w@example.com' });
  expect(synced).toMatchObject({ ok: true, conflictCopies: [] });
  expect(await fs.readFile(path.join(dir, 'Manuscript/02 Calm.md'), 'utf8')).toBe('Written elsewhere.');
  expect(files).toMatchObject({ 'README.md': 'Mine', 'art/map.txt': 'x', 'gitscribe.json': expect.stringContaining('By-Hand') });
  expect(files['Manuscript/01 The Storm.md']).toContain(chapter.meta.id);
});

it('starts a story in an empty repository and keeps its README', async () => {
  const files = remote({ 'README.md': 'About my book' });
  const { root: dir } = await account.api.openGitHubStory({ repo: 'me/blank', branch: 'master' });
  expect((await readBinder(dir, 'Manuscript')).children!.map(d => d.title)).toEqual(['Chapter 1']);
  expect(await fs.readFile(path.join(dir, 'README.md'), 'utf8')).toBe('About my book');
  expect(await syncProject(dir, { name: 'W', email: 'w@example.com' })).toMatchObject({ ok: true, conflictCopies: [] });
  expect(Object.keys(files)).toEqual(expect.arrayContaining(['README.md', 'gitscribe.json', 'Manuscript/chapter-1.md']));
});

it('opens the copy already here, and leaves nothing behind when a repository is not a story', async () => {
  remote({ 'Manuscript/one.md': 'One.' });
  const first = await account.api.openGitHubStory({ repo: 'me/story', branch: 'master' });
  projects = [{ root: path.join(dataDir, 'missing') }, first];
  root = null;
  expect(await account.api.openGitHubStory({ repo: 'Me/Story', branch: 'master' })).toEqual(first);
  expect(root).toBe(first.root);
  expect(await fs.readdir(path.join(dataDir, 'ChadGPT'))).toEqual(['story']);
  remote({ 'src/index.js': 'code', 'README.md': 'An app' });
  await expect(account.api.openGitHubStory({ repo: 'me/code', branch: 'master' })).rejects.toThrow('Manuscript');
  await expect(account.api.openGitHubStory({ repo: '../../etc', branch: 'master' })).rejects.toThrow('GitHub project');
  expect(await fs.readdir(path.join(dataDir, 'ChadGPT'))).toEqual(['story']);
  expect(root).toBe(first.root);
});

// Opt-in, run by CI on Windows and Mac: gh's wording has changed before, and a fake can't notice that.
it.runIf(process.env.CHAD_LIVE_GITHUB)('gets a real code from GitHub', async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  const code = await account.api.startGitHubSignIn();
  expect(code).toMatchObject({ userCode: expect.stringMatching(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/), verificationUrl: 'https://github.com/login/device' });
  await account.api.signOutGitHub();
}, 120_000);
