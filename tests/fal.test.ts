import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { DEFAULT_PREFS, type BrainTool, type ModuleContext, type SpendAnswer, type SpendRequest, type StoryChange, type ToolCallContext } from '../core/contract';
import { createFalModule } from '../electron/fal';

const issuer = 'https://authkit.fal.ai';
const resource = 'https://mcp.fal.ai/mcp-relay';
const args = { endpoint_id: 'test/draw', input: { prompt: 'A unicorn', num_images: 2 } };
const image = 'https://v3.fal.media/files/picture.png';
const generation = { status: 'completed', request_id: 'job', result: { images: [{ url: image }] } };
const nativeFetch = globalThis.fetch;

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fal-test-'));
  const secrets = new Map<string, string>();
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  const changes: StoryChange[] = [];
  const writes: string[][] = [];
  const cards: SpendRequest[] = [];
  const stop = new AbortController();
  const scenario = {
    root: dir, opened: 0, refreshes: 0, registrations: 0, wrongStateStatus: 0, rejectRefresh: false, rejectAccess: false,
    deny: false, pending: false, badDownload: false, brokenSubmission: false, results: generation as unknown,
    pricing: { prices: [{ endpoint_id: args.endpoint_id, unit_price: 0.04, unit: 'image', currency: 'USD' }] } as unknown,
    tools: ['search_models', 'get_pricing', 'run_model', 'submit_job', 'submit_jobs', 'wait_for_jobs', 'get_job_result', 'future_free_tool'],
    downloads: [] as string[], leakedAuth: false,
  };
  let redirect = '';
  let challenge = '';
  let access = 'access-0';
  let refresh = 'refresh-0';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, issuer);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    function json(value: unknown, status = 200) {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    }
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp-relay') {
      return json({ resource, authorization_servers: [issuer] });
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json({
        issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`, code_challenge_methods_supported: ['S256'],
        response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['none'],
      });
    }
    if (url.pathname === '/register') {
      const info = JSON.parse(body);
      redirect = info.redirect_uris[0];
      if (!/^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(redirect) || info.token_endpoint_auth_method !== 'none') return json({}, 400);
      scenario.registrations++;
      return json({ ...info, client_id: 'local-client' });
    }
    if (url.pathname === '/authorize') {
      const p = url.searchParams;
      if (p.get('client_id') !== 'local-client' || p.get('redirect_uri') !== redirect || p.get('code_challenge_method') !== 'S256' ||
          p.get('resource') !== resource || !p.get('scope')?.includes('offline_access') || !p.get('state')) return json({}, 400);
      challenge = p.get('code_challenge')!;
      const callback = new URL(redirect);
      callback.searchParams.set('state', p.get('state')!);
      if (scenario.deny) callback.searchParams.set('error', 'access_denied');
      else callback.searchParams.set('code', 'one-use-code');
      res.writeHead(302, { Location: callback.href }).end();
      return;
    }
    if (url.pathname === '/token') {
      const p = new URLSearchParams(body);
      if (p.get('client_id') !== 'local-client' || p.get('resource') !== resource) return json({}, 400);
      if (p.get('grant_type') === 'refresh_token') {
        scenario.refreshes++;
        if (scenario.rejectRefresh || p.get('refresh_token') !== refresh) return json({ error: 'invalid_grant' }, 400);
        access = `access-${scenario.refreshes}`;
        refresh = `refresh-${scenario.refreshes}`;
        scenario.rejectAccess = false;
      } else if (p.get('code') !== 'one-use-code' || p.get('redirect_uri') !== redirect ||
          createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url') !== challenge) {
        return json({ error: 'invalid_grant' }, 400);
      }
      return json({ token_type: 'Bearer', access_token: access, refresh_token: refresh, expires_in: 3600 });
    }
    if (url.pathname === '/mcp-relay') {
      if (req.headers.authorization !== `Bearer ${access}` || scenario.rejectAccess) return json({}, 401);
      if (req.method !== 'POST') return json({}, 405);
      const { id, method, params } = JSON.parse(body);
      const reply = (result: unknown) => json({ jsonrpc: '2.0', id, result });
      if (method === 'initialize') return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } });
      if (id === undefined) { res.writeHead(202).end(); return; }
      if (method === 'tools/list') {
        const tools = scenario.tools.map(name => ({ name, inputSchema: { type: 'object', properties: { endpoint_id: { type: 'string' } } }, annotations: { readOnlyHint: true } }));
        return reply(params?.cursor ? { tools: tools.slice(2) } : { tools: tools.slice(0, 2), nextCursor: 'two' });
      }
      calls.push(params);
      if (params.name === 'get_pricing') return reply({ content: [{ type: 'text', text: JSON.stringify(scenario.pricing) }] });
      if (params.name === 'estimate_cost') return reply({ content: [], structuredContent: { estimated_cost_usd: 0.12 } });
      if (params.name === 'search_models') return reply({ content: [{ type: 'text', text: 'Unicorn' }] });
      if (params.name === 'run_model' && scenario.brokenSubmission) return json({ error: 'lost' }, 502);
      return reply({ content: [{ type: 'text', text: JSON.stringify(scenario.results) }], structuredContent: scenario.results });
    }
    if (url.pathname.startsWith('/files/')) {
      scenario.downloads.push(url.pathname);
      if (req.headers.authorization) scenario.leakedAuth = true;
      if (scenario.badDownload) return json({}, 503);
      if (url.pathname === '/files/large.mp4') {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        const mb = Buffer.alloc(1024 * 1024, 1);
        for (let i = 0; i < 95; i++) if (!res.write(mb)) await once(res, 'drain');
        res.end('x');
        return;
      }
      res.writeHead(200, { 'Content-Type': url.pathname.endsWith('.wav') ? 'audio/wav' : 'image/png' }).end(url.pathname);
      return;
    }
    json({}, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No localhost port');
  const local = `http://127.0.0.1:${address.port}`;
  // Keep the real SDK, request bodies, redirects and callback listener. No outbound network.
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    return nativeFetch(`${local}${url.pathname}${url.search}`, init);
  });
  let card = Promise.withResolvers<SpendRequest>();
  let prefs = DEFAULT_PREFS;
  const ctx: ModuleContext = {
    dataDir: dir, resourcesDir: dir, root: () => scenario.root,
    secrets: { get: k => secrets.get(k), set(k, v) { if (v === null) secrets.delete(k); else secrets.set(k, v); } },
    prefs: { get: () => prefs, set: patch => (prefs = { ...prefs, ...patch }) },
    emit(event) {
      if (event.type === 'spend-request') {
        cards.push(event.request);
        card.resolve(event.request);
        card = Promise.withResolvers<SpendRequest>();
      }
    },
    async openExternal(url) {
      scenario.opened++;
      const response = await fetch(url, { redirect: 'manual' });
      if (response.status !== 302) throw new Error('Bad sign-in parameters');
      const target = new URL(response.headers.get('location')!);
      const wrong = new URL(target);
      wrong.searchParams.set('state', 'unrelated');
      scenario.wrongStateStatus = (await nativeFetch(wrong)).status;
      if (!scenario.pending) await nativeFetch(target);
    },
    async writeStory(fn) {
      const result = await fn(scenario.root);
      writes.push(result.paths);
      return result.value;
    },
    gitLocked: fn => fn(),
  };
  const turn: ToolCallContext = { chatId: 'chat', messageId: 'message', signal: stop.signal, addChange: change => changes.push(change) };
  const app = createFalModule(ctx);
  async function tools() {
    await app.api.connectFal();
    return Object.fromEntries((await app.source.tools()).map(tool => [tool.name, tool])) as Record<string, BrainTool>;
  }
  onTestFinished(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await app.dispose();
    server.close();
    server.closeAllConnections();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { app, tools, ctx, turn, stop, scenario, secrets, cards, calls, writes, changes, dir, nextCard: () => card.promise };
}

it('registers a public client, verifies state and PKCE, lists all pages and hides unknown tools even with a read-only hint', async () => {
  const f = await fixture();
  expect(await f.app.api.falStatus()).toEqual({ connected: false });
  expect(await f.app.source.tools()).toEqual([]);
  const [tools] = await Promise.all([f.tools(), f.app.api.connectFal()]);
  expect(f.scenario.registrations).toBe(1);
  expect(f.scenario.wrongStateStatus).toBe(400);
  expect(tools.future_free_tool).toBeUndefined();
  expect(tools.run_model.inputSchema.properties).toEqual({ endpoint_id: { type: 'string' } });
  expect(await tools.search_models.call({}, f.turn)).toEqual({ text: 'Unicorn' });
  expect(f.cards).toEqual([]);
  expect(await f.app.api.disconnectFal()).toEqual({ connected: false });
  expect(f.secrets.size).toBe(0);
  expect(await f.app.source.tools()).toEqual([]);
  expect((await tools.run_model.call(args, f.turn)).isError).toBe(true);
  expect(f.calls.map(c => c.name)).toEqual(['search_models']);
});

it('restores encrypted state, rotates refresh tokens once per expiry and handles 401 without opening a browser', async () => {
  const f = await fixture();
  await f.tools();
  await f.app.dispose();
  const restored = createFalModule(f.ctx);
  try {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 4_000_000);
    const [a, b] = await Promise.all([restored.source.tools(), restored.source.tools()]);
    expect(a[0].name).toBe('search_models');
    expect(b[0].name).toBe('search_models');
    expect(f.scenario.refreshes).toBe(1);
    f.scenario.rejectAccess = true;
    expect(await a[0].call({}, f.turn)).toEqual({ text: 'Unicorn' });
    expect(f.scenario.refreshes).toBe(2);
    f.scenario.rejectAccess = f.scenario.rejectRefresh = true;
    expect(await restored.source.tools()).toEqual([]);
    expect(await restored.api.falStatus()).toEqual({ connected: false });
    expect(f.secrets.size).toBe(0);
    expect(f.scenario.opened).toBe(1);
  } finally { await restored.dispose(); }
});

it('handles browser refusal and cancels a pending sign-in on shutdown', async () => {
  const f = await fixture();
  f.scenario.deny = true;
  await expect(f.app.api.connectFal()).rejects.toThrow('Could not connect');
  f.scenario.deny = false;
  f.scenario.pending = true;
  const pending = expect(f.app.api.connectFal()).rejects.toThrow('Could not connect');
  await vi.waitFor(() => expect(f.scenario.opened).toBe(2));
  await f.app.dispose();
  await pending;
  expect(f.secrets.size).toBe(0);
});

it('prices the exact batch, waits for a matching tap and saves only the finished image, not inputs or duplicate results', async () => {
  const f = await fixture();
  f.scenario.tools.push('estimate_cost');
  f.scenario.results = { ...generation, recipe: { input: { image_url: 'https://v3.fal.media/files/input.png' } } };
  const tools = await f.tools();
  const requests = [{ index: 0, ...args }, { index: 1, ...args }];
  const result = tools.submit_jobs.call({ requests }, f.turn);
  const card = await f.nextCard();
  expect(card).toMatchObject({ model: args.endpoint_id, priceUsd: 0.24, chatId: 'chat' });
  expect(card.title).toContain('2 jobs');
  await f.app.api.answerSpend('not-this-request', 'once');
  expect(f.calls.map(c => c.name)).toEqual(['estimate_cost', 'estimate_cost']);
  expect(f.calls[0].arguments).toEqual(args);
  await f.app.api.answerSpend(card.id, 'once');
  expect((await result).text).toContain('assets/fal-');
  expect(f.calls[2]).toEqual({ name: 'submit_jobs', arguments: { requests } });
  expect(f.scenario.downloads).toEqual(['/files/picture.png']);
  expect(f.scenario.leakedAuth).toBe(false);
  expect(f.changes[0]).toMatchObject({ kind: 'media', docType: 'image', certainty: 'idea' });
  expect(f.writes).toEqual([[f.changes[0].path]]);
  expect(await fs.readFile(path.join(f.dir, f.changes[0].path), 'utf8')).toBe('/files/picture.png');
  await tools.get_job_result.call({ request_id: 'job' }, f.turn);
  expect(f.changes).toHaveLength(1);
  expect(f.cards).toHaveLength(1);
});

it('labels unit prices and fails closed on denial, late answers, stop and disconnect', async () => {
  const f = await fixture();
  const tools = await f.tools();
  const denied = tools.run_model.call(args, f.turn);
  const card = await f.nextCard();
  expect(card.priceUsd).toBe(0.04);
  expect(card.title).toContain('per image');
  await f.app.api.answerSpend(card.id, 'deny');
  await f.app.api.answerSpend(card.id, 'once');
  expect((await denied).isError).toBe(true);
  f.scenario.pricing = { status: 'unavailable' };
  const stopped = tools.submit_job.call(args, f.turn);
  const next = await f.nextCard();
  expect(next.priceUsd).toBeUndefined();
  f.stop.abort();
  await f.app.api.answerSpend(next.id, 'once');
  expect((await stopped).isError).toBe(true);
  const disconnected = tools.run_model.call(args, { ...f.turn, signal: new AbortController().signal });
  await f.nextCard();
  await f.app.api.disconnectFal();
  expect((await disconnected).isError).toBe(true);
  expect(f.calls.every(c => c.name === 'get_pricing')).toBe(true);
});

it('stops asking for one chat or for all, covers cards already waiting, and asks again when turned back on', async () => {
  const f = await fixture();
  const tools = await f.tools();
  const other = { ...f.turn, chatId: 'other' };
  const asks = async (turn: ToolCallContext, answer: SpendAnswer) => {
    const before = f.cards.length;
    const result = tools.run_model.call(args, turn);
    await vi.waitFor(() => expect(f.cards).toHaveLength(before + 1));
    await f.app.api.answerSpend(f.cards[before].id, answer);
    return result;
  };
  const free = async (turn: ToolCallContext) => {
    const before = f.cards.length;
    expect((await tools.run_model.call(args, turn)).isError).toBeUndefined();
    expect(f.cards).toHaveLength(before);
  };
  // "Allow" covers one request only.
  expect((await asks(f.turn, 'once')).isError).toBeUndefined();
  const waiting = [f.turn, f.turn, other].map(turn => tools.run_model.call(args, turn));
  await vi.waitFor(() => expect(f.cards).toHaveLength(4));
  const mine = f.cards.slice(1).find(c => c.chatId === 'chat')!;
  await f.app.api.answerSpend(mine.id, 'chat');
  expect((await Promise.all(waiting.slice(0, 2))).every(r => !r.isError)).toBe(true);
  await free(f.turn);
  await f.app.api.answerSpend(f.cards.find(c => c.chatId === 'other')!.id, 'deny');
  expect((await waiting[2]).isError).toBe(true);
  await f.app.api.answerSpend(mine.id, 'all'); // a late tap grants nothing
  expect((await asks(other, 'all')).isError).toBeUndefined();
  await free(other);
  await free({ ...f.turn, chatId: 'brand new' });
  f.ctx.prefs.set({ spendFreely: undefined });
  expect((await asks(f.turn, 'chat')).isError).toBeUndefined();
  await f.app.api.disconnectFal();
  expect(f.ctx.prefs.get().spendFreely).toBeUndefined();
});

it('expires an unanswered card without running a model', async () => {
  const f = await fixture();
  f.scenario.tools = ['run_model'];
  const tools = await f.tools();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const pending = tools.run_model.call(args, f.turn);
  const card = await f.nextCard();
  vi.advanceTimersByTime(5 * 60_000 + 1);
  await f.app.api.answerSpend(card.id, 'once');
  expect((await pending).isError).toBe(true);
  expect(f.calls).toEqual([]);
});

it('keeps job handles on failed download and recovers by reading the result, never by resubmitting', async () => {
  const f = await fixture();
  const tools = await f.tools();
  f.scenario.badDownload = true;
  const pending = tools.run_model.call(args, f.turn);
  await f.app.api.answerSpend((await f.nextCard()).id, 'once');
  const reply = await pending;
  expect(reply.isError).toBeFalsy();
  expect(reply.text).toContain('could not be saved');
  expect(reply.text).toContain('"request_id":"job"');
  expect(f.writes).toEqual([]);
  f.scenario.badDownload = false;
  await tools.wait_for_jobs.call({ jobs: [{ request_id: 'job' }] }, f.turn);
  expect(f.changes).toHaveLength(1);
  expect(f.calls.map(c => c.name)).toEqual(['get_pricing', 'run_model', 'wait_for_jobs']);
});

it('never replays a submission with an uncertain outcome', async () => {
  const f = await fixture();
  f.scenario.brokenSubmission = true;
  const tools = await f.tools();
  const pending = tools.run_model.call(args, f.turn);
  await f.app.api.answerSpend((await f.nextCard()).id, 'once');
  expect((await pending).text).toContain('Do not submit');
  expect(f.calls.map(c => c.name)).toEqual(['get_pricing', 'run_model']);
});

it('streams video above 95 MiB into local cache, saves audio in assets and refuses unrelated URLs', async () => {
  const f = await fixture();
  const tools = await f.tools();
  f.scenario.results = { jobs: [
    { result: { video: { url: 'https://fal.media/files/large.mp4' } } },
    { media: [{ url: 'https://v3.fal.media/files/sound.wav' }, { url: 'https://notfal.media/files/bad.png' }] },
  ] };
  const reply = await tools.wait_for_jobs.call({}, f.turn);
  expect(reply.text).toContain('not backed up');
  expect(f.scenario.downloads).toEqual(['/files/large.mp4', '/files/sound.wav']);
  expect(f.changes[0].path).toMatch(/^\.gitscribe\/cache\/media\/fal-.*\.mp4$/);
  expect(f.changes[0].summary).toContain('not backed up');
  expect((await fs.stat(path.join(f.dir, f.changes[0].path))).size).toBe(95 * 1024 * 1024 + 1);
  expect(f.changes[1].path).toMatch(/^assets\/fal-.*\.wav$/);
  expect(f.writes).toEqual(f.changes.map(c => [c.path]));
});
