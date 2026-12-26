// Drives the real ChadGPT app from a first launch. No AI account is needed: the brain step is
// passed by marking setup as done, and the clipper stands in for Chad writing to the story,
// because both go through the same editor lock.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChadApi } from '../../core/contract';

const SHOTS = path.resolve('test-results');
const ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
let base: string;
let app: ElectronApplication;
let page: Page;
const errors: string[] = [];

const call = <K extends keyof ChadApi>(name: K, ...args: Parameters<ChadApi[K]>) =>
  page.evaluate(([n, a]) => window.gitscribe!.invoke(n as string, ...(a as unknown[])), [name, args] as const) as ReturnType<ChadApi[K]>;
const shot = (name: string) => page.screenshot({ path: path.join(SHOTS, `chad-${name}.png`) });

async function clip(route: string, body: object, token?: string) {
  const res = await fetch(`http://127.0.0.1:47615${route}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
  });
  return { status: res.status, data: await res.json() };
}

beforeAll(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'chad-e2e-'));
  app = await electron.launch({ args: ['.'], env: { ...process.env, GITSCRIBE_USER_DATA: path.join(base, 'data'), GH_CONFIG_DIR: base } });
  page = await app.firstWindow();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.setViewportSize({ width: 1440, height: 900 });
});

afterAll(async () => {
  await app?.close();
  fs.rmSync(base, { recursive: true, force: true });
});

it('opens on Chad and leads to picking a brain', async () => {
  await page.getByText('I assumed workout coach').waitFor();
  await page.waitForTimeout(700); // let the real sprite sheet start, for the screenshot
  await shot('1-hello');
  await page.getByRole('button', { name: 'Choose a brain' }).click();
  await page.getByRole('button', { name: /ChatGPT/ }).waitFor();
  await shot('2-brain');
});

it('opens a new story with the chat beside the book', async () => {
  await call('setPrefs', { onboarded: true });
  const story = await call('createStory', 'The Fog');
  expect(story.root.startsWith(fs.realpathSync(base)) || story.root.startsWith(base)).toBe(true);
  await page.reload();
  await page.locator('.book-pane .ProseMirror').waitFor();
  await shot('3-chat');
});

it('saves what was typed before anything else writes to the story, and keeps the editor usable', async () => {
  const { pairingCode } = await call('clipperStatus');
  const { data: { token } } = await clip('/pair', { code: pairingCode });
  const { data: { story } } = await clip('/status', {}, token);
  await page.locator('.book-pane .ProseMirror').click();
  await page.keyboard.type('Tom shut the door.');
  // No pause: the 800 ms autosave has not run yet.
  const saved = await clip('/clip', { story, title: 'Fog facts', url: 'https://example.com/fog', text: 'Fog is a cloud that touches the ground.' }, token);
  expect(saved.status).toBe(200);
  const root = (await call('createChat')) && path.join(base, 'data/Documents/ChadGPT/The Fog');
  expect(fs.readFileSync(path.join(root, 'Manuscript/chapter-1.md'), 'utf8')).toContain('Tom shut the door.');
  expect(fs.readdirSync(path.join(root, 'Research')).some((f) => f.includes('fog-facts'))).toBe(true);
  await page.locator('.book-pane .ProseMirror').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' It stayed shut.');
  await page.waitForTimeout(1500);
  expect(fs.readFileSync(path.join(root, 'Manuscript/chapter-1.md'), 'utf8')).toContain('It stayed shut.');
  await shot('4-typed');
});

it('says plainly what to do when no brain is installed, and keeps the message', async () => {
  const [chat] = await call('listChats');
  const { assistant } = await call('sendMessage', { chatId: chat.id, text: 'Who is Tom?' });
  await expect.poll(async () => (await call('readChat', chat.id)).find((m) => m.id === assistant.id)?.status, { timeout: 10_000 }).toBe('error');
  const messages = await call('readChat', chat.id);
  expect(messages[0].text).toBe('Who is Tom?');
  expect(messages[1].error).toMatch(/Install ChatGPT/);
  await shot('5-no-brain');
});

it('turns a long paste into an attachment that keeps its italics, and leaves a short one as text', async () => {
  const paste = (text: string, html: string) => page.locator('#chat-draft').evaluate((el, [t, h]) => {
    const data = new DataTransfer();
    data.setData('text/plain', t);
    data.setData('text/html', h);
    return el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, [text, html] as const);
  expect(await paste('Just a line.', '')).toBe(true); // left to the browser
  const long = 'She never came back. '.repeat(300).trim();
  expect(await paste(long, `<p>${long.replace('never', '<i>never</i>')}</p>`)).toBe(false);
  await page.getByText('Pasted text, 1,200 words.md').waitFor();
  const assets = path.join(base, 'data/Documents/ChadGPT/The Fog/assets');
  const file = fs.readdirSync(assets).find((f) => f.startsWith('pasted-text'))!;
  expect(fs.readFileSync(path.join(assets, file), 'utf8')).toContain('She *never* came back. She never');
  await page.getByTitle(/^Remove Pasted text/).click();
});

it('lets the writer change accounts later and shows the clipper pairing code', async () => {
  await call('resetClipperPairing');
  await page.getByRole('button', { name: 'Accounts and backup' }).click();
  const { pairingCode } = await call('clipperStatus');
  await page.getByText(pairingCode).waitFor();
  await page.getByText('Your story is only on this computer.').waitFor();
  await shot('6-accounts');
  await page.keyboard.press('Escape');
});

it('ran without errors in the page', () => {
  expect(errors).toEqual([]);
});

it('writes an adventure by hand and plays it, with every choice leading where it says', async () => {
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  await page.locator('.modal input.field').fill('The Cave');
  await page.getByLabel(/Adventure book/).check();
  await page.getByRole('button', { name: 'Create project' }).click();
  await page.getByRole('region', { name: 'The Cave' }).waitFor();
  await page.locator('.choices').waitFor();
  await page.locator('.book-pane .ProseMirror').click();
  await page.keyboard.type('Something in the cave is humming.');
  // Typing starts at once: the first letters must land in the new choice.
  await page.getByRole('button', { name: 'Add a choice' }).click();
  await page.keyboard.type('Run home');
  await page.getByLabel('Where choice 1 leads').selectOption('new');
  await page.getByTitle('Open Run home').click();
  await page.getByLabel('The story ends here').check();
  await page.locator('.book-pane .ProseMirror').click();
  await page.keyboard.type('It was a good day.');
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  const book = page.frameLocator('iframe[title="Your adventure"]');
  await book.getByRole('link', { name: 'Run home' }).click();
  await book.getByText('It was a good day.').waitFor();
  expect(await book.getByText('Something in the cave').isVisible()).toBe(false);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await book.getByText('Something in the cave').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /^Map/ }).click();
  await page.locator('.map-page.ending').waitFor();
  expect(await page.getByLabel('To finish').count()).toBe(0);
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});
