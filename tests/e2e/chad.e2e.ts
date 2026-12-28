// Drives the real ChadGPT app from a first launch. No AI account is needed: the brain step is
// passed by marking setup as done, and the clipper stands in for Chad writing to the story,
// because both go through the same editor lock.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Locator, type Page } from 'playwright';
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

it('keeps the cursor and every key while something else is saved to the book', async () => {
  const editor = page.locator('.book-pane .ProseMirror');
  const { pairingCode } = await call('clipperStatus');
  const { data: { token } } = await clip('/pair', { code: pairingCode });
  const { data: { story } } = await clip('/status', {}, token);
  await editor.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  const typed = 'Nobody answered, so he sat down on the step and counted the lamps along the quay, one by one, until the last of them went out.';
  const saves = (async () => { for (let i = 0; i < 6; i++) await clip('/clip', { story, title: `Lamp ${i}`, url: 'https://example.com/lamp', text: 'A lamp is a light.' }, token); })();
  await page.keyboard.type(typed, { delay: 12 });
  await saves;
  await page.keyboard.type(' The end.');
  await expect.poll(() => editor.innerText()).toContain(`${typed} The end.`);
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

it('builds the adventure on the map: write in a page, move it, draw, rename and remove lines, delete a page', async () => {
  const story = path.join(base, 'data/Documents/ChadGPT/The Cave');
  const file = (name: string) => fs.readFileSync(path.join(story, 'Manuscript', `${name}.md`), 'utf8');
  const card = (title: string) => page.locator('.react-flow__node', { hasText: title });
  const dot = (title: string) => card(title).locator('.react-flow__handle.source');
  const centre = async (target: Locator) => {
    const box = (await target.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const drag = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 12 });
    await page.mouse.up();
  };
  const writing = page.locator('.map-editor .ProseMirror');
  await page.getByRole('button', { name: /^Map/ }).click();

  // Clicking a page is enough to type in it.
  await card('Run home').click();
  await expect.poll(() => writing.evaluate((el) => el === document.activeElement && el.textContent)).toContain('good day');
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' Truly.');
  await expect.poll(() => file('run-home')).toContain('Truly.');

  const before = await centre(card('Run home'));
  await drag(before, { x: before.x + 150, y: before.y + 60 });
  await expect.poll(async () => Math.round((await centre(card('Run home'))).x - before.x)).toBeGreaterThan(120);
  const settings = () => JSON.parse(fs.readFileSync(path.join(story, 'gitscribe.json'), 'utf8'));
  await expect.poll(() => Object.keys(settings().adventureMap ?? {}).length).toBe(2);

  // An empty spot makes a page, named by the choice that leads there, ready to write in.
  const start = await centre(dot('The beginning'));
  await drag(start, { x: start.x - 180, y: start.y + 130 });
  await page.locator('form.modal input.field').fill('Go inside');
  await page.keyboard.press('Enter');
  await card('Go inside').waitFor();
  await expect.poll(() => writing.evaluate((el) => el === document.activeElement && el.textContent)).toBe('');
  await page.keyboard.type('It is dark.');
  await expect.poll(() => file('go-inside')).toContain('It is dark.');
  expect(file('the-beginning')).toContain('Go inside');

  // Dropping a line anywhere on a page connects it, then asks for the words.
  await drag(await centre(dot('Go inside')), await centre(card('Run home')));
  const words = page.locator('.map-editor').getByLabel('Choice 1', { exact: true });
  await expect.poll(() => words.evaluate((el) => el === document.activeElement)).toBe(true);
  await page.keyboard.type('Run for it');
  await page.locator('.map-choice', { hasText: 'Run for it' }).waitFor();
  const home = /^id: (.+)$/m.exec(file('run-home'))![1];
  await expect.poll(() => file('go-inside')).toMatch(new RegExp(`text: Run for it\\s+to: ${home}`));
  await page.waitForTimeout(700);
  await shot('7-map');

  // Removing a line keeps the words, and the next line drawn picks them up again.
  await page.locator('.map-choice', { hasText: 'Run for it' }).hover();
  await page.locator('.map-choice', { hasText: 'Run for it' }).getByTitle('Remove this line').click();
  await page.locator('.map-choice', { hasText: 'Run for it' }).waitFor({ state: 'detached' });
  await expect.poll(() => file('go-inside')).not.toContain(home);
  expect(file('go-inside')).toContain('Run for it');
  await drag(await centre(dot('Go inside')), await centre(card('Run home')));
  await page.locator('.map-choice', { hasText: 'Run for it' }).waitFor();

  // Closing and opening the map again keeps the arrangement and the text.
  await page.keyboard.press('Escape');
  await page.locator('.adventure-view').waitFor({ state: 'detached' });
  await page.locator('.book-pane .ProseMirror').waitFor();
  const pinned = settings().adventureMap;
  await page.getByRole('button', { name: /^Map/ }).click();
  await card('Go inside').waitFor();
  expect(settings().adventureMap).toEqual(pinned);
  const reopened = await page.evaluate((root) => window.gitscribe!.invoke('openProject', root), story) as { settings: { adventureMap?: object } };
  expect(reopened.settings.adventureMap).toEqual(pinned);

  // Escape in the question closes the question, not the map.
  await page.getByRole('button', { name: 'New page', exact: true }).last().click();
  await page.locator('form.modal input.field').press('Escape');
  await page.locator('form.modal').waitFor({ state: 'detached' });
  expect(await page.locator('.adventure-map').count()).toBe(1);

  page.once('dialog', (d) => void d.accept());
  await card('Go inside').click();
  await expect.poll(() => writing.textContent()).toBe('It is dark.');
  await page.getByRole('button', { name: 'Delete this page' }).click();
  await card('Go inside').waitFor({ state: 'detached' });
  expect(fs.existsSync(path.join(story, 'Manuscript/go-inside.md'))).toBe(false);
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

it('shows a picture on a person, finds people and chapters by any words, and jumps to the match', async () => {
  const sheet = path.join(base, 'data/Documents/ChadGPT/The Cave/Characters/ada-reyes.md');
  await page.getByRole('button', { name: 'People', exact: true }).click();
  await page.getByRole('button', { name: 'New person' }).first().click();
  await page.locator('form.modal input.field').fill('Ada Reyes');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Add a picture' }).waitFor();
  const png = fs.readFileSync(path.resolve('docs/images/chad.png')).toString('base64');
  await page.locator('.sheet-picture button').evaluate((el, data) => {
    const files = new DataTransfer();
    files.items.add(new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], 'Ada.png', { type: 'image/png' }));
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: files, bubbles: true, cancelable: true }));
  }, png);
  const picture = page.locator('.sheet-picture img');
  await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await expect.poll(() => fs.readFileSync(sheet, 'utf8')).toContain('portrait: ../assets/ada.png');
  expect(await page.locator('.book-pane .ProseMirror img').count()).toBe(0);
  await shot('8-picture');

  await page.locator('.book-pane .ProseMirror').click();
  await page.keyboard.press('Control+End');
  for (let i = 0; i < 40; i++) await page.keyboard.press('Enter');
  await page.keyboard.type('She was humming when they found her.');
  await page.keyboard.press('ControlOrMeta+f');
  await page.keyboard.type('hum');
  const results = page.getByRole('region', { name: 'Search results' });
  await results.getByRole('region', { name: 'Book results' }).getByText('The beginning').waitFor();
  const person = results.getByRole('region', { name: 'People results' });
  await expect.poll(() => person.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await shot('9-search');
  await person.locator('.line').click();
  await picture.waitFor();
  const found = () => page.evaluate(() => [...(CSS.highlights.get('found') ?? [])].map((r) => {
    const box = (r as Range).getBoundingClientRect();
    return { text: r.toString(), seen: box.top > 0 && box.bottom < window.innerHeight };
  }));
  await expect.poll(found).toEqual([{ text: 'hum', seen: true }]);
  // The match is marked, not selected, so typing cannot wipe it out.
  expect(await page.evaluate(() => getSelection()!.toString())).toBe('');

  await page.getByRole('button', { name: 'Results' }).click();
  await page.locator('#book-search').fill('Reyez');
  await results.getByText('These are close').waitFor();
  await page.keyboard.press('Enter');
  await picture.waitFor();
  await page.getByRole('button', { name: 'Close search' }).click();
  expect(await found()).toEqual([]);
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('button', { name: 'Add a picture' }).waitFor();
  await expect.poll(() => fs.readFileSync(sheet, 'utf8')).not.toContain('portrait');
  expect(errors).toEqual([]);
});

it('connects people, shows each tie on both pages, and keeps it when someone is renamed', async () => {
  const file = (name: string) => fs.readFileSync(path.join(base, 'data/Documents/ChadGPT/The Cave/Characters', `${name}.md`), 'utf8');
  const add = async (name: string) => {
    await page.getByRole('button', { name: 'New person' }).first().click();
    await page.locator('form.modal input.field').fill(name);
    await page.keyboard.press('Enter');
    await expect.poll(() => page.getByLabel('Page title').inputValue()).toBe(name);
  };
  await add('Bo');
  await add('Tom Harrow');
  const ties = page.getByLabel('Connections', { exact: true });
  await ties.getByLabel('Add to Love interest').selectOption('Ada Reyes');
  await ties.getByLabel('Add to Allies').selectOption('Bo');
  await expect.poll(() => file('tom-harrow')).toMatch(/allies:\s+- Bo\s[\s\S]*love_interests:\s+- Ada Reyes/);
  await shot('10-connections');

  await ties.getByRole('button', { name: 'Ada Reyes', exact: true }).click();
  await ties.getByText('Loved by').waitFor();
  await ties.getByRole('button', { name: 'Tom Harrow', exact: true }).waitFor();
  await page.getByLabel('Page title').fill('Ada Vance');
  await page.keyboard.press('Enter');
  await expect.poll(() => file('tom-harrow')).toContain('- Ada Vance');
  // Renaming a page must not leave it.
  await page.waitForTimeout(1200);
  expect(await page.getByLabel('Page title').inputValue()).toBe('Ada Vance');
  await ties.getByRole('button', { name: 'Tom Harrow', exact: true }).click();
  await ties.getByRole('button', { name: 'Ada Vance', exact: true }).waitFor();

  // An ally works both ways, and is taken off where it was added.
  await ties.getByRole('button', { name: 'Bo', exact: true }).click();
  await expect.poll(() => page.getByLabel('Page title').inputValue()).toBe('Bo');
  await ties.getByRole('button', { name: 'Tom Harrow', exact: true }).waitFor();
  expect(await ties.getByTitle('Remove Tom Harrow').count()).toBe(0);
  await ties.getByRole('button', { name: 'Tom Harrow', exact: true }).click();
  await ties.getByTitle('Remove Bo').click();
  await expect.poll(() => file('tom-harrow')).not.toContain('- Bo');
  expect(errors).toEqual([]);
});
