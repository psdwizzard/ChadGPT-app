// A shared repository stays on GitHub. The local git history contains only the writing
// project; a downloaded subtree is a commit based on the last successful exchange.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import git, { type TreeEntry } from 'isomorphic-git';
import * as G from './git';
import { GitHub } from './github';
import { adoptProject, atomicWrite, createProject, isProject, projectKind, readSettings, SETTINGS_FILE } from './project';
import type { SyncResult, SyncState, SyncTarget } from './types';

const defaults: SyncTarget = { branch: G.BRANCH, folder: '', pullRequest: false };
type Tracking = {
  remote: string;
  target: SyncTarget;
  // Local commit matching the target branch, not the monorepo's commit ID.
  base?: string;
  pending?: { branch: string; base: string; head: string; review?: { number: number; url: string } };
};
const trackingFile = (dir: string) => path.join(dir, '.git', 'gitscribe-sync.json');
const save = (dir: string, state: Tracking) => atomicWrite(trackingFile(dir), JSON.stringify(state));
const head = (dir: string) => git.resolveRef({ fs, dir, ref: 'HEAD' });

function checkPath(name: string) {
  for (const part of name.split('/')) {
    if (!part || /[\\:*?"<>|\x00-\x1f]|[. ]$/.test(part) || /^(\.git|git~1|con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(part)) {
      throw new Error(`Invalid project path: ${name}. Use a relative path like Writing/Story.`);
    }
  }
}

function normalize(input: SyncTarget): SyncTarget {
  const branch = input.branch.trim() || G.BRANCH;
  if (/^[-/]|[.\/]$|\.\.|@\{|[\x00-\x20\x7f~^:?*\[\\]/.test(branch) || branch === 'HEAD' || branch === '@' ||
      branch.split('/').some(p => !p || p.startsWith('.') || p.endsWith('.lock'))) {
    throw new Error('Enter a Git branch name, not a URL or path.');
  }
  const folder = input.folder.trim().replace(/([^/])\/$/, '$1');
  if (folder) checkPath(folder);
  return { branch, folder, pullRequest: input.pullRequest };
}

function scoped(target: SyncTarget) {
  return target.folder !== '' || target.branch !== G.BRANCH || target.pullRequest;
}

async function tracking(dir: string): Promise<Tracking | undefined> {
  try {
    const state: Tracking = JSON.parse(await fs.promises.readFile(trackingFile(dir), 'utf8'));
    state.target = normalize(state.target);
    return state;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

export async function connection(dir: string): Promise<{ remote?: string; target: SyncTarget }> {
  const state = await tracking(dir);
  return state ? { remote: state.remote, target: state.target } : { remote: await G.getRemote(dir), target: defaults };
}

export async function configure(dir: string, remote: string, input: SyncTarget) {
  const target = remote ? normalize(input) : defaults;
  const old = await tracking(dir);
  if (old?.remote === remote && old.target.branch === target.branch && old.target.folder === target.folder &&
      old.target.pullRequest === target.pullRequest) return;
  if (remote && scoped(target)) {
    new GitHub(remote); // Validate the address before changing a working connection.
    const same = old?.remote === remote && old.target.branch === target.branch && old.target.folder === target.folder;
    // Do not leave a pushable origin pointing at the root of the shared repo.
    await G.setRemote(dir, '');
    await save(dir, { remote, target, base: same ? old.base : undefined });
  } else {
    await G.setRemote(dir, remote);
    if (old) await fs.promises.unlink(trackingFile(dir));
  }
}

export async function projectSyncState(dir: string): Promise<SyncState> {
  const state = await tracking(dir);
  if (!state) return G.syncState(dir);
  const dirty = await G.hasChanges(dir);
  if (state.pending?.review) {
    return { state: 'review', url: state.pending.review.url, dirty: dirty || await head(dir) !== state.pending.base };
  }
  if (dirty || state.pending || !state.base || await head(dir) !== state.base) return { state: 'dirty' };
  return { state: 'synced' };
}

// Never initialize over an unrelated folder, even if the user selected the repo root.
function checkProject(files: string[]) {
  if (projectKind(files) === 'other') throw new Error('That folder contains other files. Choose an empty one, or one with a Manuscript folder.');
}

async function manifest(dir: string, ref: string) {
  const files = new Map<string, string>();
  await git.walk({ fs, dir, trees: [git.TREE({ ref })], map: async (p, [entry]) => {
    if (!entry || p === '.' || await entry.type() === 'tree') return true;
    checkPath(p);
    if (await entry.mode() !== 0o100644) throw new Error(`Only ordinary project files can be synced: ${p}`);
    files.set(p, await entry.oid());
    return true;
  } });
  return files;
}

// GitHub's recursive tree is flat. Rebuild only the project tree, reusing local blobs.
async function importTree(dir: string, api: GitHub, files: Map<string, string>, known: Set<string>) {
  const dirs = new Map<string, TreeEntry[]>([['', []]]);
  const spellings = new Map<string, string>();
  for (const [p, oid] of files) {
    checkPath(p);
    let parent = '';
    for (const name of p.split('/')) {
      const rel = parent ? `${parent}/${name}` : name;
      const key = rel.normalize().toLowerCase();
      if (spellings.has(key) && spellings.get(key) !== rel) throw new Error(`Conflicting path spellings: ${rel}`);
      spellings.set(key, rel);
      if (rel === p) {
        dirs.get(parent)!.push({ path: name, mode: '100644', type: 'blob', oid });
      } else if (!dirs.has(rel)) dirs.set(rel, []);
      parent = rel;
    }
    if (!known.has(oid)) {
      const blob = await api.blob(oid);
      if (await git.writeBlob({ fs, dir, blob }) !== oid) throw new Error(`Incomplete download: ${p}. Try Sync again.`);
      known.add(oid);
    }
  }
  // Children were inserted after their parents, so write them in reverse order.
  for (const [rel, entries] of [...dirs].reverse()) {
    const oid = await git.writeTree({ fs, dir, tree: entries });
    if (!rel) return oid;
    const slash = rel.lastIndexOf('/');
    dirs.get(rel.substring(0, slash))!.push({ path: rel.slice(slash + 1), mode: '040000', type: 'tree', oid });
  }
  throw new Error('Missing project tree.');
}

async function importCommit(dir: string, api: GitHub, files: Map<string, string>, author: G.Author, base?: string) {
  checkProject([...files.keys()]);
  const previous = base ? await manifest(dir, base) : new Map<string, string>();
  if (base && previous.has(SETTINGS_FILE) && !files.has(SETTINGS_FILE)) {
    throw new Error('The project disappeared from GitHub. Check the branch and folder before syncing.');
  }
  if (base && previous.size === files.size && [...files].every(([p, oid]) => previous.get(p) === oid)) return base;
  const tree = await importTree(dir, api, files, new Set(previous.values()));
  return git.commit({ fs, dir, author, tree, parent: base ? [base] : [], noUpdateBranch: true, message: 'Downloaded writing project' });
}

/** Fill an empty folder from GitHub. False when there is no story in it yet, only room for one. */
export async function downloadInto(dir: string, remote: string, input: SyncTarget, author: G.Author, token?: string) {
  const target = normalize(input);
  if (scoped(target)) {
    const api = new GitHub(remote, token);
    const { files } = await api.read(target.branch, target.folder);
    await G.ensureRepo(dir);
    const base = await importCommit(dir, api, files, author);
    await git.writeRef({ fs, dir, ref: `refs/heads/${G.BRANCH}`, value: base });
    await git.checkout({ fs, dir, ref: G.BRANCH, force: true });
    await save(dir, { remote, target, base });
  } else await G.cloneRepo(remote, dir, token);
  if (await isProject(dir)) return true;
  const names = (await fs.promises.readdir(dir)).filter(p => p !== '.git');
  checkProject(names);
  if (projectKind(names) === 'empty') return false;
  await adoptProject(dir, projectName(remote, target));
  await G.commitAll(dir, author, 'Opened in ChadGPT');
  return true;
}

function projectName(remote: string, target: SyncTarget) {
  return target.folder.split('/').pop() || remote.replace(/\/$/, '').replace(/\.git$/, '').split('/').pop()!;
}

export async function downloadProject(parent: string, remote: string, input: SyncTarget, author: G.Author, token?: string) {
  const target = normalize(input);
  const name = projectName(remote, target);
  if (!name || !remote.startsWith('https://')) throw new Error('Enter the HTTPS repository address.');
  checkPath(name);
  const dir = path.join(parent, name);
  // Reserve a fresh directory; failed downloads must not strand a half-created project.
  try {
    await fs.promises.mkdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    throw new Error(`A folder named "${name}" already exists there. Choose a different location.`);
  }
  try {
    if (!(await downloadInto(dir, remote, target, author, token))) {
      await createProject(dir, name);
      await G.commitAll(dir, author, 'Created project');
    }
    await readSettings(dir);
    return dir;
  } catch (e) {
    await fs.promises.rm(dir, { recursive: true, force: true });
    throw e;
  }
}

async function changesFor(dir: string, local: string, files: Map<string, string>, folder: string) {
  const prefix = folder ? `${folder}/` : '';
  const ours = await manifest(dir, local);
  if (!ours.has(SETTINGS_FILE)) throw new Error('Missing local gitscribe.json. Restore it before syncing.');
  const changes = new Map<string, Uint8Array | null>();
  for (const [p, oid] of ours) {
    if (files.get(p) !== oid) changes.set(prefix + p, (await git.readBlob({ fs, dir, oid })).blob);
  }
  for (const p of files.keys()) if (!ours.has(p)) changes.set(prefix + p, null);
  return changes;
}

export async function syncProject(dir: string, author: G.Author, token?: string): Promise<SyncResult> {
  const state = await tracking(dir);
  if (!state) return G.sync(dir, author, token);
  const { branch, folder, pullRequest } = state.target;
  const api = new GitHub(state.remote, token);
  const result: SyncResult = { ok: false, pulled: 0, pushed: false, message: '', conflictCopies: [] };
  try {
    await G.commitAll(dir, author);
    if (state.pending?.review) {
      const review = await api.review(state.pending.review.number);
      if (review.status !== 'open') {
        // A PR can merge while a later Sync is still publishing to its branch.
        // Never treat those later edits as already included in the merge.
        if (review.status === 'merged' && review.head === state.pending.head) state.base = state.pending.base;
        delete state.pending;
        await save(dir, state);
        if (review.status === 'closed') throw new Error('The pull request was closed without merging. Your work is local. Sync again to propose it again.');
      }
    }
    const remote = await api.read(state.pending?.branch ?? branch, folder);
    const cursor = state.pending ?? state;
    if (!cursor.base && remote.files.has(SETTINGS_FILE)) {
      const local = await head(dir);
      if ((await changesFor(dir, local, remote.files, folder)).size) {
        throw new Error('That folder already has a different writing project. Use Download from GitHub or choose an empty folder.');
      }
      cursor.base = local;
    }
    const incoming = await importCommit(dir, api, remote.files, author, cursor.base);
    if (incoming !== cursor.base) {
      Object.assign(result, await G.mergeCommit(dir, author, incoming));
      cursor.base = incoming;
      if (state.pending) state.pending.head = remote.head;
      await save(dir, state); // A failed push must not apply the same incoming edits twice.
    }
    const local = await head(dir);
    const changes = await changesFor(dir, local, remote.files, folder);
    const title = `Update ${folder || 'writing project'} from GitScribe`;
    if (changes.size) {
      if (pullRequest && !state.pending) {
        const name = `gitscribe/${randomUUID()}`;
        await api.createBranch(name, remote.head);
        state.pending = { branch: name, base: incoming, head: remote.head };
        await save(dir, state);
      }
      const published = await api.publish(state.pending?.branch ?? branch, remote.head, changes, title);
      if (state.pending) state.pending.head = published;
      result.pushed = true;
    } else if (state.pending) state.pending.head = remote.head;
    (state.pending ?? state).base = local;
    await save(dir, state);
    if (state.pending) {
      if (!state.pending.review) {
        state.pending.review = await api.openPullRequest(state.pending.branch, branch, title);
        await save(dir, state);
      }
      result.pullRequestUrl = state.pending.review.url;
      result.message = `Saved to pull request #${state.pending.review.number}. Waiting for merge into ${branch}.`;
    } else result.message = 'Synced. Everything is backed up.';
    if (result.conflictCopies.length) result.message += ` Kept both versions of ${result.conflictCopies.length} conflicting file(s).`;
    result.ok = true;
  } catch (e) {
    result.message = (e as Error).message;
  }
  return result;
}
