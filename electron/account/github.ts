import type { ModuleContext } from '../../core/contract';
import { BRANCH } from '../../core/git';
import { configure, connection } from '../../core/sync';
import { existingLogin, existingToken } from './existing';
import { beginLogin, type Login } from './login';

const signedOut = { configured: true, signedIn: false };

// Never forward responses, fetch exceptions or credentials to the renderer or logs.
async function request<T>(url: string, signal: AbortSignal, token: string, body?: object): Promise<T> {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: {
      Accept: 'application/json', 'User-Agent': 'ChadGPT',
      ...(body && { 'Content-Type': 'application/json' }),
      Authorization: `Bearer ${token}`,
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    redirect: 'error',
  }).catch(() => { throw new Error('Can’t reach GitHub. Check your connection and try again.'); });
  if (response.status === 401) throw new SignInRequired('Sign in to GitHub again.');
  if (response.status === 422) throw new Error('GitHub can’t use that backup name. Try a different one.');
  if (response.status === 403) throw new Error('GitHub denied access. Check your GitHub permissions and try again.');
  if (response.status === 429) throw new Error('GitHub is busy. Try again in a few minutes.');
  if (!response.ok) throw new Error('GitHub couldn’t finish that. Please try again.');
  return response.json().catch(() => { throw new Error('GitHub didn’t answer. Try again.'); });
}

class SignInRequired extends Error {}

export function github(ctx: ModuleContext) {
  const lifetime = new AbortController();
  let pending: Login | undefined;

  return {
    async dispose() {
      lifetime.abort();
      await pending?.cancel();
    },
    async githubStatus() {
      const token = ctx.secrets.get('github');
      if (!token) return { ...signedOut, existing: await existingLogin() };
      try {
        const { login } = await request<{ login: string }>('https://api.github.com/user', lifetime.signal, token);
        return { configured: true, signedIn: true, login };
      } catch (error) {
        if (error instanceof SignInRequired) return { ...signedOut, existing: await existingLogin() };
        throw error;
      }
    },
    async useExistingGitHub() {
      const token = await existingToken(ctx.dataDir, lifetime.signal);
      // Keep it only once GitHub accepts it.
      const { login } = await request<{ login: string }>('https://api.github.com/user', lifetime.signal, token);
      ctx.secrets.set('github', token);
      return { configured: true, signedIn: true, login };
    },
    async startGitHubSignIn() {
      const old = pending;
      pending = beginLogin(ctx);
      void old?.cancel();
      return pending.code;
    },
    async finishGitHubSignIn() {
      const attempt = pending;
      if (!attempt) throw new Error('Get a new GitHub code and try again.');
      try {
        return await attempt.finish();
      } finally {
        if (pending === attempt) pending = undefined;
      }
    },
    async signOutGitHub() {
      const attempt = pending;
      pending = undefined;
      ctx.secrets.set('github', null);
      await attempt?.cancel();
      return signedOut;
    },
    async createStoryRepo(name: string) {
      const root = ctx.root();
      if (!root) throw new Error('Open your story first.');
      const token = ctx.secrets.get('github');
      if (!token) throw new SignInRequired('Sign in to GitHub first.');
      const repo = name.trim().replace(/[^a-zA-Z0-9_.-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 100);
      if (!repo) throw new Error('Choose a backup name with letters or numbers.');
      return ctx.gitLocked(async () => {
        if (ctx.root() !== root) throw new Error('Open the story you want to back up and try again.');
        if ((await connection(root)).remote) throw new Error('This story already has a backup location.');
        const result = await request<{ private: boolean; clone_url: string }>('https://api.github.com/user/repos',
          lifetime.signal, token, { name: repo, private: true, auto_init: false });
        if (result.private !== true || !/^https:\/\/github\.com\/[\w-]+\/[\w.-]+\.git$/.test(result.clone_url)) {
          throw new Error('GitHub didn’t confirm a private backup. Nothing was uploaded.');
        }
        const target = { branch: BRANCH, folder: '', pullRequest: false };
        await configure(root, result.clone_url, target);
        return { url: result.clone_url, target };
      });
    },
  };
}
