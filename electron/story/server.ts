import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { BrainTool, ToolCallContext, ToolSource } from '../../core/contract';
import { messageFor } from './storage';

type Grant = { context: ToolCallContext; tools: Map<string, BrainTool>; active: Set<Promise<unknown>>; current: () => boolean };

/** No MCP session id or cookies: the bearer is the sole, turn-scoped authority. */
export class StoryServer {
  private grants = new Map<string, Grant>();
  private host = '';
  private ready?: Promise<void>;
  private http = http.createServer((req, res) => {
    this.serve(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  private async listen() {
    this.http.listen(0, '127.0.0.1');
    await once(this.http, 'listening');
    const addr = this.http.address();
    if (!addr || typeof addr === 'string') throw new Error('Could not start the story tools.');
    this.host = `127.0.0.1:${addr.port}`;
  }

  async grant(context: ToolCallContext, story: BrainTool[], sources: ToolSource[], current: () => boolean) {
    context.signal.throwIfAborted();
    await (this.ready ??= this.listen());
    const tools = new Map(story.map(tool => [tool.name, tool]));
    // An optional provider being offline must not stop the writer from working on the book.
    for (const result of await Promise.allSettled(sources.map(s => s.tools()))) {
      if (result.status === 'rejected') continue;
      for (const tool of result.value) if (!tools.has(tool.name)) tools.set(tool.name, tool);
    }
    context.signal.throwIfAborted();
    const token = randomBytes(32).toString('base64url');
    const active = new Set<Promise<unknown>>();
    const key = `Bearer ${token}`;
    this.grants.set(key, { context, tools, active, current });
    return {
      mcp: { url: `http://${this.host}/mcp`, token },
      revoke: async () => {
        this.grants.delete(key);
        // Let any write that passed the editor lock finish before committing the final cards.
        await Promise.allSettled(active);
      },
    };
  }

  private async serve(req: http.IncomingMessage, res: http.ServerResponse) {
    const { host, origin, authorization } = req.headers;
    if (host !== this.host || (origin !== undefined && origin !== `http://${this.host}`)) return res.writeHead(403).end();
    if (req.url !== '/mcp') return res.writeHead(404).end();
    const grant = this.grants.get(authorization ?? '');
    if (!grant || grant.context.signal.aborted || !grant.current()) return res.writeHead(401).end();
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
    if (Number(req.headers['content-length']) > 8 * 1024 * 1024) return res.writeHead(413).end();

    // Stateless SDK transport per request so concurrent chats cannot share a handler or stream.
    const server = new Server({ name: 'chad-story', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...grant.tools.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema: inputSchema as Tool['inputSchema'] })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
      const tool = grant.tools.get(params.name);
      try {
        if (!tool || !grant.current() || this.grants.get(authorization!) !== grant) throw new Error('This tool is not available now.');
        const signal = AbortSignal.any([grant.context.signal, extra.signal]);
        signal.throwIfAborted();
        const task = tool.call(params.arguments ?? {}, { ...grant.context, signal });
        grant.active.add(task);
        const result = await task.finally(() => grant.active.delete(task));
        return { content: [{ type: 'text', text: result.text }], isError: result.isError };
      } catch (err) {
        return { content: [{ type: 'text', text: messageFor(err) }], isError: true };
      }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => { void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }

  async close() {
    this.grants.clear();
    if (!this.http.listening) return;
    const closed = once(this.http, 'close');
    this.http.close();
    this.http.closeAllConnections();
    await closed;
  }
}
