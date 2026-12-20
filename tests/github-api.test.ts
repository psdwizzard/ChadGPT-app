import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHub } from '../core/github';

const api = 'https://api.github.com/repos/example/book';
const github = new GitHub('https://github.com/example/book.git', 'test-token');
const branch = { commit: { sha: 'head', commit: { tree: { sha: 'root' } } } };
const folder = { path: 'Writing', type: 'tree', mode: '040000', sha: 'writing' };
const file = { path: 'intro.md', type: 'blob', mode: '100644', sha: 'intro' };
const request = vi.fn<typeof fetch>();
const reply = (data: unknown, status = 200) => request.mockResolvedValueOnce(Response.json(data, { status }));
const body = (index: number) => JSON.parse(String(request.mock.calls[index][1]?.body));

beforeEach(() => {
  request.mockReset().mockRejectedValue(new Error('Unexpected fetch'));
  vi.stubGlobal('fetch', request);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('GitHub project transport', () => {
  it.each([
    'http://github.com/example/book', 'https://github.com.invalid/example/book',
    'https://token@github.com/example/book', 'https://github.com/example/book/tree/main',
    'https://github.com/example/book?secret', 'https://github.com/example/..',
  ])('rejects non-repository URLs without echoing credentials: %s', (url) => {
    const connect = () => new GitHub(url, 'test-token');
    expect(connect).toThrow(/GitHub URL/);
    expect(connect).not.toThrow(/token|secret/);
  });

  it('descends only the chosen subtree and returns project-relative blob paths at one head', async () => {
    reply(branch);
    reply({ tree: [folder, { path: 'unrelated', type: 'commit', mode: '160000' }] });
    reply({ tree: [{ ...folder, path: 'Book One', sha: 'book' }] });
    reply({ tree: [file, { ...folder, path: 'Images' }, { ...file, path: 'Images/map.png', sha: 'map' }] });
    expect(await github.read('draft/v2', 'Writing/Book One')).toEqual({
      head: 'head', files: new Map([['intro.md', 'intro'], ['Images/map.png', 'map']]),
    });
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      `${api}/branches/draft%2Fv2`, `${api}/git/trees/root`, `${api}/git/trees/writing`, `${api}/git/trees/book?recursive=1`,
    ]);
    for (const [, init] of request.mock.calls) {
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-token');
    }
  });

  it('allows a new folder but never treats a case mismatch, file, or incomplete listing as empty', async () => {
    reply(branch); reply({ tree: [folder] });
    expect(await github.read('main', 'Other')).toEqual({ head: 'head', files: new Map() });
    reply(branch); reply({ tree: [folder] });
    await expect(github.read('main', 'writing')).rejects.toThrow(/capitalization/);
    reply(branch); reply({ tree: [file] });
    await expect(github.read('main', 'intro.md')).rejects.toThrow(/not a folder/);
    reply(branch); reply({ tree: [], truncated: true });
    await expect(github.read('main', 'Other')).rejects.toThrow(/incomplete/);
    reply(branch); reply({ tree: [file], truncated: true });
    await expect(github.read('main', '')).rejects.toThrow(/incomplete/);
  });

  it.each([['blob', '120000'], ['commit', '160000'], ['blob', '100755']])('rejects %s mode %s inside the project', async (type, mode) => {
    reply(branch); reply({ tree: [{ ...file, type, mode }] });
    await expect(github.read('main', '')).rejects.toThrow(/dedicated writing folder/);
  });

  it('reads binary blobs without converting to text or requiring a token for public repositories', async () => {
    const bytes = Uint8Array.of(255, 0, 128);
    request.mockResolvedValueOnce(new Response(bytes));
    expect(await new GitHub('https://github.com/example/book/').blob('map')).toEqual(bytes);
    const [url, init] = request.mock.calls[0];
    expect(url).toBe(`${api}/git/blobs/map`);
    const headers = new Headers(init?.headers);
    expect(headers.get('accept')).toContain('raw');
    expect(headers.has('authorization')).toBe(false);
  });

  it('publishes binary slices, empty files and deletes together with an atomic head check', async () => {
    const changes = new Map<string, Uint8Array | null>([
      ['Writing/photo.png', Uint8Array.of(42, 255, 0, 42).subarray(1, 3)],
      ['Writing/blank.md', new Uint8Array()], ['Writing/old.md', null],
    ]);
    reply({ data: { createCommitOnBranch: { commit: { oid: 'next' } } } });
    expect(await github.publish('draft', 'head', changes, 'Update')).toBe('next');
    expect(request).toHaveBeenCalledWith('https://api.github.com/graphql', expect.objectContaining({ method: 'POST', redirect: 'error' }));
    expect(body(0).query).toContain('createCommitOnBranch');
    expect(body(0).variables.input).toEqual({
      branch: { repositoryNameWithOwner: 'example/book', branchName: 'draft' }, expectedHeadOid: 'head',
      message: { headline: 'Update' }, fileChanges: {
        additions: [{ path: 'Writing/photo.png', contents: '/wA=' }, { path: 'Writing/blank.md', contents: '' }],
        deletions: [{ path: 'Writing/old.md' }],
      },
    });
  });

  it('uses the specified head and base, then reuses an open pull request on retry', async () => {
    reply({ ref: 'refs/heads/review/one' }, 201);
    reply([]); reply({ number: 8 }, 201); reply([{ number: 8 }]);
    await github.createBranch('review/one', 'head');
    expect(request.mock.calls[0][0]).toBe(`${api}/git/refs`);
    expect(body(0)).toEqual({ ref: 'refs/heads/review/one', sha: 'head' });
    for (const index of [1, 3]) {
      expect(await github.openPullRequest('review/one', 'draft', 'Edits')).toEqual({
        url: 'https://github.com/example/book/pull/8', number: 8,
      });
      const url = new URL(String(request.mock.calls[index][0]));
      expect(Object.fromEntries(url.searchParams)).toEqual({ state: 'open', head: 'example:review/one', base: 'draft' });
    }
    expect(body(2)).toEqual({ head: 'review/one', base: 'draft', title: 'Edits' });
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('distinguishes a merge from closing without merging', async () => {
    const head = { sha: 'reviewed' };
    reply({ state: 'open', merged: false, head }); reply({ state: 'closed', merged: false, head }); reply({ state: 'closed', merged: true, head });
    expect(await github.review(8)).toEqual({ status: 'open', head: 'reviewed' });
    expect(await github.review(8)).toEqual({ status: 'closed', head: 'reviewed' });
    expect(await github.review(8)).toEqual({ status: 'merged', head: 'reviewed' });
    expect(request.mock.calls[0][0]).toBe(`${api}/pulls/8`);
  });

  it.each([
    ['Expected branch to point to abc but it did not', /sync again/i],
    ['Changes must be made through a pull request', /enable pull request mode/i],
    ['Resource not accessible by personal access token', /Contents.*Pull requests/],
  ] as const)('handles HTTP 200 GraphQL errors: %s', async (message, advice) => {
    reply({ data: { createCommitOnBranch: null }, errors: [{ message: `${message} test-token` }] });
    const publish = github.publish('draft', 'head', new Map([['intro.md', null]]), 'Edit');
    await expect(publish).rejects.toThrow(advice);
    await expect(publish).rejects.not.toThrow(/test-token/);
  });

  it('gives branch and access guidance without exposing server or transport errors', async () => {
    reply({ message: 'test-token' }, 404);
    await expect(github.read('unknown', '')).rejects.toThrow(/branch name.*Contents/);
    request.mockRejectedValueOnce(new Error('test-token'));
    await expect(github.read('main', '')).rejects.not.toThrow(/test-token/);
  });
});
