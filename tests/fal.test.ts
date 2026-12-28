import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { DEFAULT_PREFS, type BrainTool, type ModuleContext, type SpendAnswer, type SpendRequest, type StoryChange, type ToolCallContext } from '../core/contract';
import { createFalModule } from '../electron/fal';

// The pause between two looks at a running job.
vi.mock('node:timers/promises', () => ({ setTimeout: async (_ms: number, _value: unknown, { signal }: { signal: AbortSignal }) => { signal.throwIfAborted(); } }));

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
    /** Replies to wait_for_jobs in order; 'lost' drops the connection. The last one repeats. */
    waits: [] as unknown[], onWait() {}, uploads: [] as { path: string; type?: string; body: string }[],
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
      if (params.name === 'upload_file') {
        return reply({ content: [{ type: 'text', text: JSON.stringify({ status: 'upload_required', method: 'PUT', headers: { 'Content-Type': 'image/png' },
          upload_url: 'https://v3b.fal.media/files/new.png?signature=secret', file_url: 'https://v3b.fal.media/files/new.png' }) }] });
      }
      if (params.name === 'wait_for_jobs' && scenario.waits.length) {
        scenario.onWait();
        const next = scenario.waits.length > 1 ? scenario.waits.shift() : scenario.waits[0];
        if (next === 'lost') return json({}, 502);
        return reply({ content: [{ type: 'text', text: JSON.stringify(next) }] });
      }
      return reply({ content: [{ type: 'text', text: JSON.stringify(scenario.results) }], structuredContent: scenario.results });
    }
    if (url.pathname.startsWith('/files/') && req.method === 'PUT') {
      if (req.headers.authorization) scenario.leakedAuth = true;
      scenario.uploads.push({ path: url.pathname, type: req.headers['content-type'], body });
      res.writeHead(200).end();
      return;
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
      res.writeHead(200, { 'Content-Type': url.pathname.endsWith('.wav') ? 'audio/wav' : url.pathname.endsWith('.mp4') ? 'video/mp4' : 'image/png' }).end(url.pathname);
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
    async writeStory(fn, book = scenario.root) {
      const result = await fn(book!);
      writes.push(result.paths);
      return result.value;
    },
    gitLocked: fn => fn(),
  };
  const turn: ToolCallContext = { root: dir, chatId: 'chat', messageId: 'message', signal: stop.signal, addChange: change => changes.push(change) };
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

const job = (n: number, more: object = { status: 'pending', terminal: false }) => ({ index: n, endpoint_id: 'test/film', request_id: `film-${n}`,
  status_url: `https://queue.fal.run/film-${n}/status`, response_url: `https://queue.fal.run/film-${n}`, ...more });
const finished = (n: number) => job(n, { status: 'completed', terminal: true, result: { video: { url: `https://v3.fal.media/files/film-${n}.mp4`, content_type: 'video/mp4' } } });

it('waits for slow videos by itself, through a dropped connection, and saves each one as it finishes', async () => {
  const f = await fixture();
  const tools = await f.tools();
  f.ctx.prefs.set({ spendFreely: 'all' });
  f.scenario.results = { all_submitted: false, jobs: [job(0, { status: 'submitted' }), job(1, { status: 'submitted' }), { index: 2, endpoint_id: 'test/film', status: 'rejected' }] };
  f.scenario.waits = [{ jobs: [job(0), job(1)] }, 'lost', { jobs: [finished(0), job(1, { status: 'lookup_error', terminal: false })] }, { jobs: [job(1)] },
    { jobs: [finished(1)] }];
  const reply = await tools.submit_jobs.call({ requests: [args, args, args] }, f.turn);
  expect(reply.isError).toBeUndefined();
  expect(reply.text).not.toContain('Still being made');
  expect(f.changes.map(c => c.docType)).toEqual(['video', 'video']);
  expect(await fs.readFile(path.join(f.dir, f.changes[1].path), 'utf8')).toBe('/files/film-1.mp4');
  expect(f.calls.filter(c => c.name === 'submit_jobs')).toHaveLength(1);
  const waits = f.calls.filter(c => c.name === 'wait_for_jobs').map(c => (c.arguments.jobs as { index: number }[]).map(j => j.index));
  expect(waits).toEqual([[0, 1], [0, 1], [0, 1], [1], [1]]);
});

it('collects a video that outlasts run_model, and hands back the ticket when time runs out', async () => {
  const f = await fixture();
  const tools = await f.tools();
  f.ctx.prefs.set({ spendFreely: 'all' });
  const { endpoint_id: _, index: __, ...ticket } = job(7, { status: 'processing' });
  f.scenario.results = ticket;
  f.scenario.waits = [{ jobs: [finished(7)] }];
  await tools.run_model.call({ endpoint_id: 'test/film', input: {} }, f.turn);
  expect(f.changes).toHaveLength(1);
  expect(f.calls.at(-1)!.arguments.jobs).toEqual([expect.objectContaining({ index: 0, endpoint_id: 'test/film', request_id: 'film-7' })]);
  vi.useFakeTimers({ toFake: ['Date'] });
  f.scenario.waits = [{ jobs: [job(7)] }];
  f.scenario.onWait = () => { vi.setSystemTime(Date.now() + 4 * 60_000); };
  const reply = await tools.run_model.call({ endpoint_id: 'test/film', input: {} }, f.turn);
  expect(reply.text).toMatch(/Still being made.*never submit.*film-7/s);
  expect(f.calls.slice(-4).map(c => c.name)).toEqual(['run_model', 'wait_for_jobs', 'wait_for_jobs', 'wait_for_jobs']);
});

it('saves into the book the chat belongs to when another one is open', async () => {
  const f = await fixture();
  const tools = await f.tools();
  const other = await fs.mkdtemp(path.join(os.tmpdir(), 'fal-other-'));
  onTestFinished(() => fs.rm(other, { recursive: true, force: true }));
  const pending = tools.run_model.call(args, f.turn);
  await f.nextCard();
  f.scenario.root = other;
  await f.app.api.answerSpend(f.cards[0].id, 'once');
  expect((await pending).isError).toBeUndefined();
  expect(await fs.readFile(path.join(f.dir, f.changes[0].path), 'utf8')).toBe('/files/picture.png');
  expect(await fs.readdir(other)).toEqual([]);
});

it('ends the wait when a video fails or the writer presses Stop', async () => {
  const f = await fixture();
  const tools = await f.tools();
  f.ctx.prefs.set({ spendFreely: 'all' });
  f.scenario.results = { jobs: [job(0, { status: 'submitted' })] };
  f.scenario.waits = [{ jobs: [job(0, { status: 'failed', terminal: true, error: 'Blocked by the filter' })] }];
  expect((await tools.submit_jobs.call({ requests: [args] }, f.turn)).text).toContain('Blocked by the filter');
  f.scenario.waits = [{ jobs: [job(0)] }];
  f.scenario.onWait = () => f.stop.abort();
  expect(await tools.submit_jobs.call({ requests: [args] }, f.turn)).toEqual({ isError: true, text: 'Stopped.' });
  expect(f.changes).toEqual([]);
});

it('sends a picture from the story to fal, and nothing outside its media folders', async () => {
  const f = await fixture();
  f.scenario.tools.push('upload_file');
  const { upload_story_media: upload } = await f.tools();
  await fs.mkdir(path.join(f.dir, 'assets'));
  await fs.writeFile(path.join(f.dir, 'assets/ada.png'), 'pixels');
  expect(await upload.call({ path: 'assets/ada.png' }, f.turn)).toEqual({ text: '{"url":"https://v3b.fal.media/files/new.png"}' });
  expect(f.scenario.uploads).toEqual([{ path: '/files/new.png', type: 'image/png', body: 'pixels' }]);
  expect(f.calls.at(-1)!.arguments).toEqual({ prepare_upload: true, file_name: 'ada.png', file_size: 6 });
  expect(f.scenario.leakedAuth).toBe(false);
  for (const bad of ['Manuscript/chapter-1.md', 'assets/../secret.txt', '/etc/hosts', 'assets/missing.png', undefined]) {
    expect((await upload.call({ path: bad }, f.turn)).isError).toBe(true);
  }
  expect(f.scenario.uploads).toHaveLength(1);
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
