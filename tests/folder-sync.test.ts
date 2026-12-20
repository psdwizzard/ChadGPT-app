import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import { GitHub } from '../core/github';
import { commitAll, getRemote, fileHistory, readFileAt } from '../core/git';
import { createProject, readDoc, saveDoc, renameNode } from '../core/project';
import { configure, connection, downloadProject, projectSyncState, syncProject } from '../core/sync';

const url = 'https://github.com/studio/game.git';
const author = { name: 'Writer', email: 'writer@example.com' };
const target = { branch: 'scaffold', folder: 'Story', pullRequest: false };
const doc = 'Manuscript/start-here.md';
const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
let parent: string;
let branches: Map<string, Map<string, Buffer>>;
let main: Map<string, Buffer>;
let review: 'open' | 'closed' | 'merged';
let branch: string;

// Only substitute GitHub's network boundary. Use real local repositories, commits, files and merges.
beforeEach(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-folder-'));
  main = new Map([['Story/.gitkeep', Buffer.alloc(0)], ['README.md', Buffer.from('Game')], ['art/sketch.png', Buffer.from([255])]]);
  branches = new Map([['scaffold', main]]);
  const blobs = new Map<string, Buffer>();
  vi.spyOn(GitHub.prototype, 'read').mockImplementation(async (name, folder) => {
    const files = new Map<string, string>();
    const prefix = folder ? folder + '/' : '';
    for (const [p, bytes] of branches.get(name)!) {
      if (!p.startsWith(prefix)) continue;
      const { oid } = await git.hashBlob({ object: bytes });
      files.set(p.slice(prefix.length), oid);
      blobs.set(oid, bytes);
    }
    return { head: 'abc', files };
  });
  vi.spyOn(GitHub.prototype, 'blob').mockImplementation(async oid => blobs.get(oid)!);
  vi.spyOn(GitHub.prototype, 'createBranch').mockImplementation(async name => {
    branch = name;
    branches.set(name, new Map(main));
  });
  vi.spyOn(GitHub.prototype, 'publish').mockImplementation(async (name, _, changes) => {
    const destination = branches.get(name)!;
    for (const [p, bytes] of changes) {
      if (bytes === null) destination.delete(p);
      else destination.set(p, Buffer.from(bytes));
    }
    return 'published';
  });
  vi.spyOn(GitHub.prototype, 'openPullRequest').mockImplementation(async () => {
    review = 'open';
    return { number: 5, url: 'https://github.com/studio/game/pull/5' };
  });
  vi.spyOn(GitHub.prototype, 'review').mockImplementation(async () => ({ status: review, head: 'published' }));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(parent, { recursive: true, force: true });
});

describe('syncing a folder in a shared repository', () => {
  it('attaches an existing project to a placeholder folder without touching siblings, and round trips two writers', async () => {
    const a = path.join(parent, 'my-project');
    await createProject(a, 'My project');
    await commitAll(a, author);
    await configure(a, url, target);
    expect(await connection(a)).toEqual({ remote: url, target });
    expect(await getRemote(a)).toBeUndefined();
    const first = await syncProject(a, author);
    expect(first.ok, first.message).toBe(true);
    expect(main.get('Story/gitscribe.json')?.toString()).toContain('My project');
    expect([...main.keys()].filter(p => !p.startsWith('Story/'))).toEqual(['README.md', 'art/sketch.png']);
    expect(main.get('README.md')?.toString()).toBe('Game');
    expect(main.get('art/sketch.png')).toEqual(Buffer.from([255]));
    expect(main.has('Story/.gitkeep')).toBe(true);
    expect(await projectSyncState(a)).toEqual({ state: 'synced' });
    const b = await downloadProject(parent, url, target, author);
    expect(read(b, doc)).toEqual(read(a, doc));
    expect(fs.existsSync(path.join(b, 'art'))).toBe(false);
    await saveDoc(a, { ...await readDoc(a, doc), body: 'First writer.' });
    await saveDoc(b, { ...await readDoc(b, doc), body: 'Second writer.' });
    expect((await syncProject(a, author)).pushed).toBe(true);
    const second = await syncProject(b, author);
    expect(second.ok, second.message).toBe(true);
    expect(second.conflictCopies).toHaveLength(1);
    expect(read(b, second.conflictCopies[0])).toContain('First writer.');
    expect(main.get(`Story/${doc}`)?.toString()).toContain('Second writer.');
    expect((await syncProject(a, author)).pushed).toBe(false);
    expect(read(a, doc)).toContain('Second writer.');
    const versions = await Promise.all((await fileHistory(a, doc)).map(h => readFileAt(a, h.oid, doc)));
    expect(versions).toEqual(expect.arrayContaining([
      expect.stringContaining('Start here'), expect.stringContaining('First writer.'), expect.stringContaining('Second writer.'),
    ]));
  });

  it('creates a project from .gitkeep, opens and updates one PR, and resumes from the merged branch', async () => {
    const dir = await downloadProject(parent, url, { ...target, pullRequest: true }, author);
    expect(await projectSyncState(dir)).toEqual({ state: 'dirty' });
    const first = await syncProject(dir, author);
    expect(first.pullRequestUrl, first.message).toContain('/pull/5');
    expect(main.has(`Story/${doc}`)).toBe(false);
    expect(branches.get(branch)!.has(`Story/${doc}`)).toBe(true);
    expect(await projectSyncState(dir)).toEqual({ state: 'review', url: first.pullRequestUrl, dirty: false });
    await renameNode(dir, doc, 'Opening');
    await commitAll(dir, author);
    expect(await projectSyncState(dir)).toMatchObject({ state: 'review', dirty: true });
    const second = await syncProject(dir, author);
    expect(second.pullRequestUrl, second.message).toBe(first.pullRequestUrl);
    expect(branches.get(branch)!.has(`Story/${doc}`)).toBe(false);
    expect(branches.get(branch)!.get('Story/Manuscript/opening.md')?.toString()).toContain('title: Opening');
    expect(GitHub.prototype.openPullRequest).toHaveBeenCalledTimes(1);
    review = 'merged';
    branches.set('scaffold', new Map(branches.get(branch)!));
    branches.delete(branch);
    const merged = await syncProject(dir, author);
    expect(merged.ok, merged.message).toBe(true);
    expect(merged.pullRequestUrl).toBeUndefined();
    expect(await projectSyncState(dir)).toEqual({ state: 'synced' });
  });

  it('keeps an edit published after a teammate merged an earlier PR head', async () => {
    const dir = await downloadProject(parent, url, { ...target, pullRequest: true }, author);
    await syncProject(dir, author);
    const merged = new Map(branches.get(branch)!);
    await saveDoc(dir, { ...await readDoc(dir, doc), body: 'Written during the merge.' });
    await syncProject(dir, author);
    branches.set('scaffold', merged);
    vi.mocked(GitHub.prototype.review).mockResolvedValueOnce({ status: 'merged', head: 'earlier' });
    const result = await syncProject(dir, author);
    expect(result.pushed, result.message).toBe(true);
    expect(read(dir, doc)).toContain('Written during the merge.');
    expect(GitHub.prototype.createBranch).toHaveBeenCalledTimes(2);
  });

  it('recovers from a failed PR creation, then keeps local work if closed without merge', async () => {
    const dir = await downloadProject(parent, url, { ...target, pullRequest: true }, author);
    vi.mocked(GitHub.prototype.openPullRequest).mockRejectedValueOnce(new Error('Permission denied'));
    expect(await syncProject(dir, author)).toMatchObject({ ok: false, message: 'Permission denied' });
    const retry = await syncProject(dir, author);
    expect(retry.pullRequestUrl).toContain('/pull/5');
    expect(GitHub.prototype.createBranch).toHaveBeenCalledTimes(1);
    expect(GitHub.prototype.publish).toHaveBeenCalledTimes(1);
    review = 'closed';
    const old = branch;
    expect((await syncProject(dir, author)).message).toMatch(/closed without merging/);
    expect((await syncProject(dir, author)).pushed).toBe(true);
    expect(branch).not.toBe(old);
    expect(branches.get(branch)!.get(`Story/${doc}`)?.toString()).toEqual(read(dir, doc));
  });

  it('creates nested folders, retries stale heads without losing edits, and refuses to delete a missing project', async () => {
    const dir = await downloadProject(parent, url, { ...target, folder: 'Writing/Book One/' }, author);
    vi.mocked(GitHub.prototype.publish).mockRejectedValueOnce(new Error('Branch changed'));
    expect(await syncProject(dir, author)).toMatchObject({ ok: false, message: 'Branch changed' });
    expect((await syncProject(dir, author)).pushed).toBe(true);
    expect(main.get(`Writing/Book One/${doc}`)?.toString()).toBe(read(dir, doc));
    for (const p of main.keys()) if (p.startsWith('Writing/')) main.delete(p);
    expect((await syncProject(dir, author)).message).toMatch(/disappeared/);
    expect(read(dir, doc)).toContain('Start here');
  });

  it('does not initialize over existing remote or local work', async () => {
    await expect(downloadProject(parent, url, { ...target, folder: 'art' }, author)).rejects.toThrow(/other files/);
    const dir = await downloadProject(parent, url, target, author);
    await expect(downloadProject(parent, url, target, author)).rejects.toThrow(/already exists/);
    expect(read(dir, doc)).toContain('Start here');
    await configure(dir, url, { ...target, folder: 'art' });
    expect((await syncProject(dir, author)).ok).toBe(false);
    expect(GitHub.prototype.publish).not.toHaveBeenCalled();
  });

  it.each(['../outside', '/absolute', 'Story/../art', '.Git/config', 'C:\\work', 'Story//Docs', 'Story/.'])('rejects unsafe paths: %s', async folder => {
    await expect(downloadProject(parent, url, { ...target, folder }, author)).rejects.toThrow(/relative path/);
    expect(GitHub.prototype.read).not.toHaveBeenCalled();
  });

  it('keeps standalone main projects on the original git remote when no folder is set', async () => {
    await createProject(parent, 'Standalone');
    await commitAll(parent, author);
    const root = { branch: 'main', folder: '', pullRequest: false };
    await configure(parent, url, root);
    expect(await connection(parent)).toEqual({ remote: url, target: root });
    expect(await projectSyncState(parent)).toEqual({ state: 'ahead', commits: 1 });
    await configure(parent, '', target);
    expect(await projectSyncState(parent)).toEqual({ state: 'no-remote' });
  });
});
