import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { imageSize } from 'image-size';
import { EFFORTS, type BrainEvent, type BrainModel, type BrainTurn } from '../../core/contract';
import { Cli, type Launch } from './cli';
import { activity, failure } from './events';

// --bare would also turn off the CLI's own subscription sign-in.
const printFlags = [
  '-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages',
  '--restricted', '--disable-slash-commands', '--no-chrome', '--strict-mcp-config',
  '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--tools', 'WebSearch',
  '--allowedTools', 'WebSearch,mcp__story__*', '--disallowedTools', 'EndConversation',
];

export async function claudeAccount(launch: Launch, action: 'status' | 'login' | 'logout') {
  if (action !== 'status') {
    // auth login opens its own browser and handles the loopback callback itself.
    const args = action === 'login' ? ['auth', 'login', '--claudeai'] : ['auth', 'logout'];
    const auth = await Cli.start(launch, 'claude', args);
    try {
      for await (const _ of auth.lines) { /* Never forward login output. */ }
      if (await auth.exit !== 0) throw new Error('Account change failed');
    } finally {
      await auth.close();
    }
  }
  const cli = await Cli.start(launch, 'claude', ['auth', 'status', '--json']);
  try {
    cli.end();
    let text = '';
    for await (const line of cli.lines) text += line;
    // Signed out is valid JSON with exit status 1.
    const status: { loggedIn: boolean; email?: string; subscriptionType?: string } = JSON.parse(text);
    return { signedIn: status.loggedIn, account: status.email ?? status.subscriptionType };
  } finally {
    await cli.close();
  }
}

export async function claudeModels(launch: Launch): Promise<BrainModel[]> {
  const cli = await Cli.start(launch, 'claude', printFlags);
  try {
    // SDK initialization lists the account's models without sending a model request.
    cli.send({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } });
    cli.end();
    for await (const line of cli.lines) {
      const frame = JSON.parse(line);
      if (frame.type !== 'control_response' || frame.response.request_id !== 'models') continue;
      const models: { value: string; displayName: string; supportedEffortLevels?: string[] }[] = frame.response.response.models;
      return models.map(model => ({
        brain: 'claude', id: model.value, label: model.displayName, isDefault: model.value === 'default',
        efforts: EFFORTS.filter(e => model.supportedEffortLevels?.includes(e)),
      }));
    }
    throw new Error('Missing model list');
  } finally {
    await cli.close();
  }
}

async function imageBlock(file: string) {
  const bytes = await readFile(file);
  const { type } = imageSize(bytes);
  if (!type || !['jpg', 'png', 'gif', 'webp'].includes(type)) throw new Error('Unsupported image');
  const media_type = type === 'jpg' ? 'image/jpeg' : `image/${type}`;
  return { type: 'image', source: { type: 'base64', media_type, data: bytes.toString('base64') } };
}

type Usage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
type Block = { type: string; id: string; name: string; text: string; tool_use_id: string; is_error?: boolean };
type Frame = {
  type: string; subtype: string; session_id: string; error?: string; errors?: string[]; result?: string; is_error?: boolean;
  tools?: string[]; mcp_servers?: { name: string; status: string }[];
  message: { content: Block[]; usage?: Usage; model?: string };
  event: { type: string; message: { usage: Usage }; delta: Block; content_block: Block; usage?: Usage };
  modelUsage?: Record<string, { contextWindow: number }>;
  rate_limit_info?: { status: string };
};

async function* replies(cli: Cli, resume: boolean): AsyncGenerator<BrainEvent> {
  const tools = new Map<string, string>();
  let streamed = false, answered = false, model = '';
  let last: Usage = {};
  for await (const line of cli.lines) {
    if (!line.trim()) continue;
    const frame: Frame = JSON.parse(line);
    if (frame.type === 'system' && frame.subtype === 'init') {
      if (frame.tools?.some(t => t !== 'WebSearch' && !t.startsWith('mcp__story__')) ||
          frame.mcp_servers?.some(s => s.name !== 'story' || s.status !== 'connected')) {
        yield { type: 'error', kind: 'other', message: 'Claude couldn’t connect to your story. Try again.' };
        return;
      }
      yield { type: 'thread', threadId: frame.session_id };
    } else if (frame.type === 'system' && frame.subtype === 'compact_boundary') {
      yield { type: 'compacted' };
    } else if (frame.type === 'rate_limit_event' && frame.rate_limit_info?.status === 'rejected') {
      yield failure('claude', 'rate_limit');
      return;
    } else if (frame.type === 'stream_event') {
      const event = frame.event;
      if (event.type === 'message_start') {
        streamed = false;
        last = event.message.usage;
      } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        streamed = answered = true;
        yield { type: 'delta', text: event.delta.text };
      } else if (event.type === 'message_delta') {
        Object.assign(last, event.usage);
      }
    } else if (frame.type === 'assistant') {
      // The CLI can report an expired login as an assistant error followed by a success result.
      if (frame.error) {
        yield failure('claude', [frame.error, frame.message.content]);
        return;
      }
      model = frame.message.model ?? model;
      if (frame.message.usage) last = frame.message.usage;
      for (const block of frame.message.content) {
        if (block.type === 'tool_use') {
          tools.set(block.id, block.name);
          yield activity(block.id, block.name, 'running');
        } else if (block.type === 'text' && !streamed) {
          answered = true;
          yield { type: 'delta', text: block.text };
        }
      }
    } else if (frame.type === 'user' && Array.isArray(frame.message.content)) {
      for (const block of frame.message.content) {
        const name = tools.get(block.tool_use_id);
        if (block.type === 'tool_result' && name) {
          tools.delete(block.tool_use_id);
          yield activity(block.tool_use_id, name, block.is_error ? 'error' : 'done');
        }
      }
    } else if (frame.type === 'result') {
      if (frame.is_error || frame.subtype !== 'success') {
        yield failure('claude', [frame.subtype, frame.errors, frame.result, cli.diagnostic], resume);
        return;
      }
      if (!answered && frame.result) yield { type: 'delta', text: frame.result };
      // result.usage sums every tool round trip, not the size of the current context.
      const contextTokens = (last.input_tokens ?? 0) + (last.cache_read_input_tokens ?? 0)
        + (last.cache_creation_input_tokens ?? 0) + (last.output_tokens ?? 0);
      if (contextTokens) yield { type: 'usage', contextTokens, contextWindow: frame.modelUsage?.[model]?.contextWindow };
      yield { type: 'done' };
      return;
    }
  }
  yield failure('claude', cli.diagnostic, resume);
}

export async function* claudeTurn(launch: Launch, turn: BrainTurn): AsyncGenerator<BrainEvent> {
  const config = { mcpServers: { story: {
    // Raise both the HTTP request deadline and idle floor while the writer decides on spending.
    type: 'http', url: turn.mcp.url, timeout: 720_000, headers: { Authorization: 'Bearer ${CHAD_MCP_TOKEN}' },
  } } };
  const file = path.join(launch.dataDir, `instructions-${randomUUID()}.txt`);
  const args = [...printFlags, '--mcp-config', JSON.stringify(config),
    '--system-prompt-file', file, '--system-prompt-snapshot', 'off'];
  if (turn.model && turn.model !== 'default') args.push('--model', turn.model);
  if (turn.effort) args.push('--effort', turn.effort);
  if (turn.threadId) args.push('--resume', turn.threadId);
  const content: unknown[] = [];
  for (const image of turn.images) content.push(await imageBlock(image));
  content.push({ type: 'text', text: turn.prompt });
  let cli: Cli | undefined;
  try {
    // Briefs can exceed the Windows command line limit; keep them off argv too.
    await writeFile(file, turn.instructions, { mode: 0o600, flag: 'wx' });
    cli = await Cli.start(launch, 'claude', args, turn.mcp.token);
    cli.send({ type: 'user', message: { role: 'user', content } });
    cli.end();
    yield* replies(cli, turn.threadId !== null);
  } finally {
    await cli?.close();
    await rm(file, { force: true });
  }
}
