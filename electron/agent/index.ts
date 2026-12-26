import type {
  BrainApi, BrainEvent, BrainId, BrainRunner, BrainStatus, Module, ModuleContext,
} from '../../core/contract';
import { claudeAccount, claudeModels, claudeTurn } from './claude';
import { codexAccount, codexModels, codexTurn } from './codex';
import { failure } from './events';
import { Binaries, names } from './install';

export function createAgentModule(ctx: ModuleContext): Module<BrainApi> & { runner: BrainRunner } {
  const binaries = new Binaries(ctx);
  const shutdown = new AbortController();
  const installs = new Map<BrainId, Promise<BrainStatus>>();
  const logins = new Map<BrainId, { controller: AbortController; result: Promise<BrainStatus> }>();
  const children = new Set<Promise<number | null>>();

  function launch(file: string, signal: AbortSignal) {
    return { file, dataDir: ctx.dataDir, signal: AbortSignal.any([signal, shutdown.signal]), children };
  }

  async function account(id: BrainId, action: 'status' | 'login' | 'logout' = 'status', cancel?: AbortSignal): Promise<BrainStatus> {
    const installed = await binaries.find(id, shutdown.signal);
    if (!installed) {
      if (action === 'login') throw new Error(`Install ${names[id]} first.`);
      return { id, installed: false, signedIn: false };
    }
    const timeout = AbortSignal.timeout(action === 'login' ? 5 * 60_000 : 30_000);
    const options = launch(installed.file, cancel ? AbortSignal.any([timeout, cancel]) : timeout);
    try {
      const status = id === 'chatgpt' ? await codexAccount(options, action, ctx) : await claudeAccount(options, action);
      options.signal.throwIfAborted();
      if (action === 'login' && !status.signedIn || action === 'logout' && status.signedIn) throw new Error();
      return { id, installed: true, version: installed.version, ...status };
    } catch {
      if (cancel?.aborted) throw new Error('Sign-in cancelled.');
      if (timeout.aborted) throw new Error(`${names[id]} took too long. Try again.`);
      const verb = action === 'login' ? 'sign in to' : action === 'logout' ? 'sign out of' : 'check';
      throw new Error(`Couldn’t ${verb} ${names[id]}. Please try again.`);
    }
  }

  async function cancelSignIn(id: BrainId) {
    const login = logins.get(id);
    login?.controller.abort();
    await login?.result.catch(() => {}); // The caller of signInBrain receives the cancellation.
  }

  const api: BrainApi = {
    brainStatus: () => Promise.all([account('chatgpt'), account('claude')]),
    installBrain(id) {
      const pending = installs.get(id);
      if (pending) return pending;
      const result = binaries.install(id, shutdown.signal).then(() => account(id)).finally(() => installs.delete(id));
      installs.set(id, result);
      return result;
    },
    signInBrain(id) {
      const login = logins.get(id);
      if (login) return login.result;
      const controller = new AbortController();
      const result = account(id, 'login', controller.signal).finally(() => logins.delete(id));
      logins.set(id, { controller, result });
      return result;
    },
    cancelSignIn,
    async signOutBrain(id) {
      await cancelSignIn(id);
      return account(id, 'logout');
    },
    async brainModels(id) {
      const installed = await binaries.find(id, shutdown.signal);
      if (!installed) return [];
      const options = launch(installed.file, AbortSignal.timeout(30_000));
      try {
        return await (id === 'chatgpt' ? codexModels(options) : claudeModels(options));
      } catch {
        throw new Error(`Couldn’t get the list of ${names[id]} models. Try again.`);
      }
    },
  };

  const runner: BrainRunner = {
    async *run(turn) {
      const { brain, signal } = turn;
      let terminal: BrainEvent = { type: 'done' };
      try {
        signal.throwIfAborted();
        const url = new URL(turn.mcp.url);
        if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password) {
          throw new Error('Expected local story server');
        }
        const installed = await binaries.find(brain, shutdown.signal);
        if (!installed) {
          terminal = { type: 'error', kind: 'other', message: `Install ${names[brain]} first.` };
        } else {
          const options = launch(installed.file, signal);
          const run = brain === 'chatgpt' ? codexTurn : claudeTurn;
          for await (const event of run(options, turn)) {
            if (options.signal.aborted) break;
            if (event.type === 'done' || event.type === 'error' || event.type === 'thread-lost') {
              terminal = event;
              break;
            }
            yield event;
          }
        }
      } catch (error) {
        terminal = failure(brain, error, turn.threadId !== null);
      }
      // Only emit the terminal event after process cleanup, so a retry can safely resume.
      yield signal.aborted || shutdown.signal.aborted ? { type: 'done' } : terminal;
    },
  };

  return {
    api, runner,
    async dispose() {
      shutdown.abort();
      await Promise.allSettled([...children, ...installs.values(), ...Array.from(logins.values(), l => l.result)]);
    },
  };
}
