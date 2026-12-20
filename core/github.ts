// GitHub-only transport for syncing a project without cloning the surrounding repository.
type Entry = { path: string; type: string; mode: string; sha: string };
type Tree = { truncated: boolean; tree: Entry[] };
type Branch = { commit: { sha: string; commit: { tree: { sha: string } } } };
type Pull = { number: number; state: 'open' | 'closed'; merged: boolean; head: { sha: string } };

const commitMutation = `mutation Publish($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid } }
}`;

// Never pass through response bodies, URLs, or fetch errors: they can contain credentials.
function failure(status: number, detail: string) {
  if (status === 401) return new Error('GitHub rejected the sign-in. Check your access token.');
  if (status === 429 || /rate limit/i.test(detail)) return new Error('GitHub rate limit reached. Try syncing again later.');
  if (/protected branch|branch protection|repository rule|through a pull request|required status check|GH006|GH013/i.test(detail))
    return new Error('GitHub blocked changes to this protected branch. Enable pull request mode.');
  if (status === 409 || /expected.*(?:head|branch)|head.*(?:changed|match)|not a fast forward|pull and try again/i.test(detail))
    return new Error('The GitHub branch has changed. Sync again to include the latest changes.');
  if (status === 404 || /could not resolve to a (?:repository|ref)/i.test(detail))
    return new Error("GitHub couldn't find the repository, branch, or requested item. Check the branch name and your token's Contents access to this repository.");
  if (status === 403 || /forbidden|permission|not accessible|unauthorized/i.test(detail))
    return new Error('Check GitHub token access to this repository: Contents (read and write), plus Pull requests (read and write) for pull request mode.');
  if (status === 422) return new Error('GitHub rejected the request. Check the branch names and whether the branch or pull request already exists.');
  return new Error(`GitHub could not complete the request${status >= 400 ? ` (HTTP ${status})` : ''}. Try syncing again.`);
}

export class GitHub {
  private readonly repo: string;
  private readonly base: string;

  constructor(url: string, private readonly token?: string) {
    const match = /^https:\/\/github\.com\/([a-z0-9-]+)\/([a-z0-9_.-]+?)\/?$/i.exec(url);
    const name = match?.[2].replace(/\.git$/i, '');
    if (!match || !name || name === '.' || name === '..') throw new Error('Use a GitHub URL like https://github.com/owner/repository.');
    this.repo = `${match[1]}/${name}`;
    this.base = `/repos/${this.repo}`;
  }

  private async request(path: string, body?: object, raw = false) {
    let response: Response;
    try {
      response = await fetch(`https://api.github.com${path}`, {
        method: body ? 'POST' : 'GET', redirect: 'error', credentials: 'omit',
        headers: {
          Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
          ...(this.token && { Authorization: `Bearer ${this.token}` }),
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body: body && JSON.stringify(body),
      });
    } catch {
      throw new Error('Could not reach GitHub. Check whether you are offline or the repository has moved.');
    }
    if (!response.ok) throw failure(response.status, await response.text().catch(() => ''));
    return response;
  }

  private async json<T>(path: string, body?: object): Promise<T> {
    const response = await this.request(path, body);
    try {
      return await response.json() as T;
    } catch {
      throw new Error('Could not read the GitHub response. Try syncing again.');
    }
  }

  private async tree(sha: string, recursive = false) {
    const result = await this.json<Tree>(`${this.base}/git/trees/${sha}${recursive ? '?recursive=1' : ''}`);
    if (result.truncated) throw new Error('GitHub returned an incomplete tree. Select a smaller project folder.');
    return result.tree;
  }

  async read(branch: string, folder: string): Promise<{ head: string; files: Map<string, string> }> {
    const { commit } = await this.json<Branch>(`${this.base}/branches/${encodeURIComponent(branch)}`);
    const head = commit.sha;
    const files = new Map<string, string>();
    let sha = commit.commit.tree.sha;
    // Resolve one directory at a time. Never recursively request the rest of a shared repo.
    for (const part of folder ? folder.split('/') : []) {
      const entries = await this.tree(sha);
      const entry = entries.find((e) => e.path === part);
      if (!entry) {
        if (entries.some((e) => e.path.toLowerCase() === part.toLowerCase()))
          throw new Error('The project folder has different capitalization on GitHub. Match its exact spelling.');
        return { head, files };
      }
      if (entry.type !== 'tree' || entry.mode !== '040000') throw new Error('The selected GitHub path is not a folder.');
      sha = entry.sha;
    }
    for (const entry of await this.tree(sha, true)) {
      if (entry.type === 'tree' && entry.mode === '040000') continue;
      if (entry.type !== 'blob' || entry.mode !== '100644')
        throw new Error(`Unsupported GitHub file mode at ${entry.path}. Select a dedicated writing folder without symlinks, submodules, or executables.`);
      files.set(entry.path, entry.sha);
    }
    return { head, files };
  }

  async blob(sha: string): Promise<Uint8Array> {
    const response = await this.request(`${this.base}/git/blobs/${encodeURIComponent(sha)}`, undefined, true);
    try {
      return new Uint8Array(await response.arrayBuffer());
    } catch {
      throw new Error('The GitHub file download was interrupted. Try syncing again.');
    }
  }

  async publish(branch: string, head: string, changes: Map<string, Uint8Array | null>, message: string): Promise<string> {
    const additions: { path: string; contents: string }[] = [];
    const deletions: { path: string }[] = [];
    for (const [path, bytes] of changes) {
      if (bytes === null) deletions.push({ path });
      else additions.push({ path, contents: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64') });
    }
    const [headline, ...lines] = message.split('\n');
    // GitHub signs this commit and atomically checks that we aren't overwriting another writer.
    const input = {
      branch: { repositoryNameWithOwner: this.repo, branchName: branch }, expectedHeadOid: head,
      message: { headline, body: lines.join('\n') || undefined }, fileChanges: { additions, deletions },
    };
    const result = await this.json<{
      data?: { createCommitOnBranch?: { commit: { oid: string } } }; errors?: unknown[];
    }>('/graphql', { query: commitMutation, variables: { input } });
    if (result.errors?.length || !result.data?.createCommitOnBranch?.commit?.oid)
      throw failure(200, JSON.stringify(result.errors ?? []));
    return result.data.createCommitOnBranch.commit.oid;
  }

  async createBranch(branch: string, head: string): Promise<void> {
    await this.json(`${this.base}/git/refs`, { ref: `refs/heads/${branch}`, sha: head });
  }

  async openPullRequest(branch: string, base: string, title: string): Promise<{ url: string; number: number }> {
    const path = `${this.base}/pulls`;
    const query = new URLSearchParams({ state: 'open', head: `${this.repo.split('/')[0]}:${branch}`, base });
    const [existing] = await this.json<Pull[]>(`${path}?${query}`);
    const { number } = existing ?? await this.json<Pull>(path, { title, head: branch, base });
    return { url: `https://github.com/${this.repo}/pull/${number}`, number };
  }

  async review(number: number) {
    const pull = await this.json<Pull>(`${this.base}/pulls/${number}`);
    return { status: pull.merged ? 'merged' as const : pull.state, head: pull.head.sha };
  }
}
