import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { DEFAULT_PREFS, type ClipperApi, type Module, type ModuleContext, type StoryChange } from '../core/contract';
import { createProject, readDoc } from '../core/project';
import { createClipModule } from '../electron/clip';

let dir: string, root: string | null, ctx: ModuleContext, clip: Module<ClipperApi>;
const changes: StoryChange[] = [];
const base = 'http://127.0.0.1:47615';
const origin = 'chrome-extension://' + 'a'.repeat(32);

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'clip-'));
  root = path.join(dir, 'book');
  await createProject(root, 'The Night Train');
  const secrets = new Map<string, string>();
  changes.length = 0;
  ctx = {
    root: () => root, dataDir: dir, resourcesDir: path.resolve('resources'),
    secrets: { get: k => secrets.get(k), set(k, v) { if (v) secrets.set(k, v); else secrets.delete(k); } },
    prefs: { get: () => DEFAULT_PREFS, set: () => DEFAULT_PREFS },
    emit() {}, async openExternal() {}, gitLocked: fn => fn(),
    async writeStory(fn) {
      const { change, paths, value } = await fn(root!);
      expect(change?.kind).toBe('clipped');
      expect(paths).toContain(change!.path);
      changes.push(change!);
      return value;
    },
  };
  clip = createClipModule(ctx);
  expect((await clip.api.clipperStatus()).running).toBe(true);
});
afterEach(async () => {
  await clip.dispose();
  await rm(dir, { recursive: true, force: true });
});

it('checks origin, code, revocation, size, source and destination before writing', async () => {
  let token = '';
  const post = (route: string, body: unknown, from = origin) => fetch(`${base}/${route}`, {
    method: 'POST', headers: { Connection: 'close', Origin: from, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const { pairingCode: code } = await clip.api.clipperStatus();
  expect((await post('pair', { code }, 'https://site.test')).status).toBe(403);
  expect((await post('pair', { code: 'wrong' })).status).toBe(403);
  token = (await (await post('pair', { code })).json()).token;
  expect((await post('pair', { code })).status).toBe(403);
  await clip.dispose();
  clip = createClipModule(ctx);
  expect((await clip.api.clipperStatus()).paired).toBe(true);
  expect((await post('status', {}, origin.replace(/a+$/, 'b'.repeat(32)))).status).toBe(401);
  const { story } = await (await post('status', {})).json();
  const data = { story, title: 'CON', url: 'https://example.test/(x)', text: '<img src=x> ![x](file:///x)' };
  for (const from of ['null', 'https://example.test', origin + '.evil']) {
    expect((await post('status', {}, from)).status).toBe(403);
    expect((await post('clip', data, from)).status).toBe(403);
  }
  expect((await post('clip', { ...data, url: 'javascript:alert(1)' })).status).toBe(400);
  expect((await post('clip', { ...data, text: 'x'.repeat(500001) })).status).toBe(400);
  expect((await post('clip', { ...data, text: undefined, image: 'PHN2Zz4=' })).status).toBe(400);
  expect((await post('clip', { ...data, story: 'z'.repeat(64) })).status).toBe(409);
  expect(changes).toEqual([]);
  expect((await post('clip', data)).status).toBe(200);
  const doc = await readDoc(root!, changes[0].path);
  expect(doc.meta.title).toBe('CON');
  expect(doc.body).toContain('&lt;img src=x&gt; !\\[x\\]');
  expect(doc.body).toMatch(/\[Source\]\(https:\/\/example.test\/%28x%29\) · \d{4}-\d\d-\d\d/);
  await clip.api.resetClipperPairing();
  expect((await post('clip', data)).status).toBe(401);
});

it.runIf(process.env.CHAD_CLIP_BROWSER === '1')('clips a real selection, readable article and image in Chromium', async () => {
  const server = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<title>Night Train</title><nav>Do not copy navigation</nav><article><h1>The station</h1>
      <p id="quote">A bell rang twice.</p><script>window.unwanted = 'never save this'</script>
      <p>${'Everyone stopped to look down the track, but the train had already gone. '.repeat(12)}</p>
      <img alt="Station" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="></article>`);
  });
  const extension = path.resolve('clipper');
  const browser = await chromium.launchPersistentContext(path.join(dir, 'profile'), { channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
  try {
    server.listen(0, '127.0.0.1');
    browser.setDefaultTimeout(4000);
    const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker');
    const page = browser.pages()[0];
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Missing fixture port');
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await page.locator('#quote').selectText();
    expect(await page.evaluate(async base => {
      try { await fetch(base + '/status', { method: 'POST', body: '{}' }); return 'read'; }
      catch { return 'blocked'; }
    }, base)).toBe('blocked');
    async function open() {
      await page.bringToFront();
      const popup = browser.waitForEvent('page');
      // Playwright does not expose toolbar windows as Pages. Keep the article active.
      await worker.evaluate('chrome.tabs.create({active:false, url:chrome.runtime.getURL(\"popup.html\")})');
      const ui = await popup;
      ui.on('pageerror', err => console.error(err));
      await ui.waitForLoadState();
      return ui;
    }
    const book = root!;
    root = null;
    let ui = await open();
    await ui.locator('#code').fill((await clip.api.clipperStatus()).pairingCode);
    await ui.getByText('Pair browser').click();
    await ui.getByText('Open a story in ChadGPT first.').waitFor();
    root = book;
    await ui.getByText('Try again').click();
    await ui.getByText('The Night Train › Research').waitFor();
    await ui.locator('#note').fill('Remember this sound');
    if (process.env.CHAD_CLIP_SCREENSHOT) await ui.locator('body').screenshot({ path: process.env.CHAD_CLIP_SCREENSHOT });
    for (const kind of ['selection', 'page', 'image']) {
      if (kind !== 'selection') ui = await open();
      await ui.locator('#kind').selectOption(kind);
      await ui.locator('#save').click();
      await ui.getByText('Saved to Research.').waitFor();
      await ui.close();
    }
    const docs = await Promise.all(changes.map(c => readDoc(book, c.path)));
    expect(docs[0].body).toContain('Remember this sound');
    expect(docs[0].body).toContain('A bell rang twice.');
    expect(docs[0].body).not.toContain('down the track');
    expect(docs[1].body).toContain('down the track');
    expect(docs[1].body).not.toMatch(/navigation|never save this/);
    const asset = /\(\.\.\/(assets\/[^)]+\.png)\)/.exec(docs[2].body)![1];
    expect((await readFile(path.join(book, asset))).subarray(1, 4).toString()).toBe('PNG');
    await clip.dispose();
    ui = await open();
    await ui.getByText(/Can’t reach ChadGPT/).waitFor();
  } finally {
    server.close();
    await browser.close();
  }
});
