import { EFFORTS, type BrainEvent, type BrainModel, type BrainTurn, type Effort, type ModuleContext } from '../../core/contract';
import { Cli, type Launch } from './cli';
import { activity, failure } from './events';

// The subset of app-server v2 consumed here (codex app-server generate-ts --experimental).
type Item = { type: string; id: string; tool: string; status: string; text: string; error?: unknown };
type Turn = { id: string; status: string; error?: unknown };
type Frame = {
  id?: number | string; method?: string; error?: unknown; result?: { turn?: Turn };
  params?: {
    loginId: string; success: boolean; item: Item; itemId: string; delta: string;
    threadId: string; turnId: string; turn: Turn; error: unknown; willRetry: boolean;
    tokenUsage: { last: { totalTokens: number }; modelContextWindow: number | null };
  };
};

/** Requests are serialized. Only turn/start needs to handle events before its reply. */
class Rpc {
  private seq = 0;
  constructor(readonly cli: Cli) {}

  request(method: string, params: unknown) {
    const id = ++this.seq;
    this.cli.send({ id, method, params });
    return id;
  }

  async read(): Promise<Frame> {
    for (;;) {
      const line = await this.cli.lines.next();
      if (line.done) throw new Error(this.cli.diagnostic);
      if (!line.value.trim()) continue;
      const frame: Frame = JSON.parse(line.value);
      if (frame.id != null && frame.method) {
        // No command, file, extra permissions or interactive fallback is ever granted.
        this.cli.send({ id: frame.id, error: { code: -32601, message: 'Not available' } });
        continue;
      }
      if (frame.error) throw new Error(JSON.stringify(frame.error));
      return frame;
    }
  }

  async call<T>(method: string, params: unknown): Promise<T> {
    const id = this.request(method, params);
    for (;;) {
      const frame = await this.read();
      if (frame.id === id) return frame.result as T;
    }
  }
}

async function connect(launch: Launch, token?: string) {
  const cli = await Cli.start(launch, 'chatgpt', ['app-server', '--stdio', '--forced-login-method', 'chatgpt'], token);
  const rpc = new Rpc(cli);
  try {
    await rpc.call('initialize', {
      clientInfo: { name: 'chadgpt', title: 'ChadGPT', version: '1' },
      capabilities: { experimentalApi: true },
    });
    cli.send({ method: 'initialized' });
    return rpc;
  } catch (error) {
    await cli.close();
    throw error;
  }
}

export async function codexAccount(launch: Launch, action: 'status' | 'login' | 'logout', ctx: ModuleContext) {
  const rpc = await connect(launch);
  try {
    if (action === 'login') {
      const login = await rpc.call<{ loginId: string; authUrl: string }>('account/login/start', { type: 'chatgpt' });
      rpc.cli.interrupt = () => rpc.request('account/login/cancel', { loginId: login.loginId });
      const url = new URL(login.authUrl);
      if (url.protocol !== 'https:' || url.hostname !== 'auth.openai.com') throw new Error('Unexpected sign-in page');
      await ctx.openExternal(login.authUrl);
      for (;;) {
        const { method, params } = await rpc.read();
        if (method !== 'account/login/completed' || params?.loginId !== login.loginId) continue;
        if (!params.success) throw new Error('Sign-in failed');
        break;
      }
    } else if (action === 'logout') {
      await rpc.call('account/logout', undefined);
    }
    type Account = { type: string; email?: string; planType?: string };
    const { account } = await rpc.call<{ account: Account | null }>('account/read', { refreshToken: false });
    return { signedIn: account?.type === 'chatgpt', account: account?.email ?? account?.planType };
  } finally {
    await rpc.cli.close();
  }
}

export async function codexModels(launch: Launch): Promise<BrainModel[]> {
  const rpc = await connect(launch);
  try {
    const models: BrainModel[] = [];
    type Model = { model: string; displayName: string; hidden: boolean; isDefault: boolean;
      defaultReasoningEffort: string; supportedReasoningEfforts: { reasoningEffort: string }[] };
    type Page = { data: Model[]; nextCursor?: string };
    let cursor: string | undefined;
    do {
      const page: Page = await rpc.call('model/list', { cursor, includeHidden: false });
      for (const model of page.data) {
        if (model.hidden) continue;
        const levels = model.supportedReasoningEfforts.map(e => e.reasoningEffort);
        models.push({
          brain: 'chatgpt', id: model.model, label: model.displayName, isDefault: model.isDefault,
          efforts: EFFORTS.filter(e => levels.includes(e)), defaultEffort: EFFORTS.find((e): e is Effort => e === model.defaultReasoningEffort),
        });
      }
      cursor = page.nextCursor;
    } while (cursor);
    return models;
  } finally {
    await rpc.cli.close();
  }
}

function config(url: string) {
  return {
    features: {
      shell_tool: false, unified_exec: false, shell_snapshot: false, view_image: false,
      apps: false, computer_use: false, browser_use: false, image_generation: false,
      plugins: false, hooks: false, multi_agent: false, multi_agent_v2: false, goals: false,
      host_skills_read: false, skill_mcp_dependency_install: false, skip_host_skill_discovery: true,
      code_mode: false, config_tools: false,
    },
    tools: { update_plan: { enabled: false }, experimental_request_user_input: { enabled: false } },
    web_search: 'disabled', project_doc_max_bytes: 0,
    mcp_servers: {
      story: {
        url, bearer_token_env_var: 'CHAD_MCP_TOKEN', required: true, startup_readiness: 'connection',
        default_tools_approval_mode: 'approve', tool_timeout_sec: 720,
      },
    },
  };
}

export async function* codexTurn(launch: Launch, turn: BrainTurn): AsyncGenerator<BrainEvent> {
  const rpc = await connect(launch, turn.mcp.token);
  try {
    const resume = turn.threadId !== null;
    const result = await rpc.call<{ thread: { id: string } }>(resume ? 'thread/resume' : 'thread/start', {
      ...(resume ? { threadId: turn.threadId, excludeTurns: true } : { environments: [] }),
      model: turn.model, baseInstructions: turn.instructions, approvalPolicy: 'never', sandbox: 'read-only',
      config: config(turn.mcp.url),
    });
    const threadId = result.thread.id;
    // Empty environments also on resume: removing shell alone does not remove apply_patch.
    const request = rpc.request('turn/start', {
      threadId, environments: [], effort: turn.effort, input: [
        { type: 'text', text: turn.prompt, text_elements: [] },
        ...turn.images.map(path => ({ type: 'localImage', path })),
      ],
    });
    yield { type: 'thread', threadId };
    let turnId: string | undefined, compacted = false;
    const streamed = new Set<string>();
    for (;;) {
      const { id, method, params: p, result } = await rpc.read();
      if (id === request || method === 'turn/started') {
        turnId = p?.turn.id ?? result?.turn?.id;
        if (!turnId) throw new Error('Missing turn id');
        rpc.cli.interrupt = () => rpc.request('turn/interrupt', { threadId, turnId });
      }
      if (!p || p.threadId !== threadId || (turnId && p.turnId && p.turnId !== turnId)) continue;
      if (method === 'item/agentMessage/delta') {
        streamed.add(p.itemId);
        yield { type: 'delta', text: p.delta };
      } else if (method === 'item/started' || method === 'item/completed') {
        const item = p.item, finished = method === 'item/completed';
        if (item.type === 'mcpToolCall') {
          yield activity(item.id, item.tool, !finished ? 'running' : item.error || item.status === 'failed' ? 'error' : 'done');
        } else if (finished && item.type === 'agentMessage' && item.text && !streamed.has(item.id)) {
          yield { type: 'delta', text: item.text };
        } else if (finished && item.type === 'contextCompaction' && !compacted) {
          compacted = true;
          yield { type: 'compacted' };
        }
      } else if (method === 'thread/compacted' && !compacted) {
        compacted = true;
        yield { type: 'compacted' };
      } else if (method === 'thread/tokenUsage/updated') {
        yield { type: 'usage', contextTokens: p.tokenUsage.last.totalTokens, contextWindow: p.tokenUsage.modelContextWindow ?? undefined };
      } else if (method === 'error' && !p.willRetry) {
        yield failure('chatgpt', p.error);
        return;
      } else if (method === 'turn/completed' && (!turnId || p.turn.id === turnId)) {
        yield p.turn.status === 'completed' ? { type: 'done' } : failure('chatgpt', p.turn.error);
        return;
      }
    }
  } finally {
    await rpc.cli.close();
  }
}
