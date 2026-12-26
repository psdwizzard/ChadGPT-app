import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InvalidClientError, InvalidGrantError, UnauthorizedClientError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { CallToolResultSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ModuleContext } from '../../core/contract';
import { RELAY, refresh, signIn, type Credentials } from './oauth';

/** One account lifetime. Tools kept by an old turn must never borrow a new account. */
export class FalSession {
  private readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;
  private credentials?: Credentials;
  private refreshing?: Promise<void>;
  private connecting?: Promise<Client>;
  private client?: Client;

  constructor(private ctx: ModuleContext) {
    const saved = ctx.secrets.get('fal');
    if (saved) this.credentials = JSON.parse(saved);
  }

  get connected() {
    return !!this.credentials && !this.signal.aborted;
  }

  private save(credentials: Credentials) {
    this.signal.throwIfAborted();
    this.ctx.secrets.set('fal', JSON.stringify(credentials));
    this.credentials = credentials;
  }

  async login() {
    if (!this.credentials) this.save(await signIn(this.ctx, this.signal));
    await this.list();
  }

  async close(forget: boolean) {
    this.lifetime.abort();
    this.credentials = undefined;
    if (forget) this.ctx.secrets.set('fal', null);
    await this.client?.close();
  }

  private async renew() {
    const current = this.credentials;
    if (!current?.tokens.refresh_token) {
      await this.close(true);
      throw new Error('Sign in to fal again.');
    }
    try {
      this.save(await refresh(current, current.tokens.refresh_token, this.signal));
    } catch (e) {
      // A network outage is not a sign-out. Only forget a rejected grant.
      if (!this.signal.aborted && (e instanceof InvalidGrantError || e instanceof InvalidClientError || e instanceof UnauthorizedClientError)) {
        await this.close(true);
      }
      throw e;
    }
  }

  async ensureToken(rejected?: Credentials) {
    this.signal.throwIfAborted();
    const current = this.credentials;
    if (!current) throw new Error('Sign in to fal first.');
    // A rotating refresh token must only be used once, even across simultaneous chats.
    if (rejected === current || (current.expiresAt !== undefined && current.expiresAt <= Date.now())) {
      this.refreshing ??= this.renew().finally(() => { this.refreshing = undefined; });
    }
    await this.refreshing;
  }

  private async connect() {
    const client = new Client({ name: 'ChadGPT', version: '1.0' });
    this.client = client;
    const transport = new StreamableHTTPClientTransport(RELAY, {
      fetch: (url, init) => {
        this.signal.throwIfAborted();
        const headers = new Headers(init?.headers);
        headers.set('Authorization', `Bearer ${this.credentials!.tokens.access_token}`);
        const signals = [this.signal, AbortSignal.timeout(90_000)];
        if (init?.signal) signals.push(init.signal);
        return fetch(url, { ...init, headers, signal: AbortSignal.any(signals), redirect: 'error' });
      },
    });
    client.onclose = () => {
      if (this.client === client) this.connecting = undefined;
    };
    await client.connect(transport, { timeout: 15_000 });
    return client;
  }

  private async request<T>(send: (client: Client) => Promise<T>, signal: AbortSignal): Promise<T> {
    await this.ensureToken();
    const credentials = this.credentials;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        const client = await (this.connecting ??= this.connect());
        signal.throwIfAborted();
        return await send(client);
      } catch (e) {
        signal.throwIfAborted();
        // Never replay an ambiguous submission. Only a definitive auth refusal is retryable.
        if (!(e instanceof StreamableHTTPError)) throw e;
        if (e.code === 404) await this.client?.close(); // stale MCP session; reconnect on the next call
        if (e.code !== 401) throw e;
        if (attempt) {
          await this.close(true);
          throw e;
        }
        await this.ensureToken(credentials);
      }
    }
  }

  async list(): Promise<Tool[]> {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.request(client => client.listTools({ cursor }, { timeout: 15_000 }), this.signal);
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  }

  call(name: string, args: Record<string, unknown>, signal: AbortSignal, timeout = 75_000): Promise<CallToolResult> {
    const params = { name, arguments: args };
    return this.request(client => client.request({ method: 'tools/call', params }, CallToolResultSchema, { signal, timeout }), signal);
  }
}
