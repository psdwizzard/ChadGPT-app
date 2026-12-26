import { inspectPage, readPage, readImage, visibleCrop } from './read.js';

const $ = id => document.getElementById(id);
let tab, page, story, content, revision = 0;

async function request(route, body = {}) {
  const { token } = await chrome.storage.local.get('token');
  const headers = { 'Content-Type': 'application/json' };
  if (token && route !== 'pair') headers.Authorization = `Bearer ${token}`;
  let response;
  try {
    response = await fetch(`http://127.0.0.1:47615/${route}`, {
      method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    throw new Error(err.name === 'TimeoutError' ? 'ChadGPT took too long. Check Research before trying again.' : 'Can’t reach ChadGPT. Open the app and try again.');
  }
  if (response.status === 401) {
    $('clip').hidden = true;
    $('destination').textContent = '';
    $('message').textContent = '';
    $('pair').hidden = false;
    $('code').focus();
    return null;
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function failed(error) {
  $('message').textContent = error.message;
  $('retry').hidden = !$('pair').hidden;
}

async function run(func, args = []) {
  const target = { tabId: tab.id };
  try {
    if (func === readPage) await chrome.scripting.executeScript({ target, files: ['vendor/Readability.js'] });
    const [frame] = await chrome.scripting.executeScript({ target, func, args });
    return frame.result;
  } catch { throw new Error('Can’t read this tab. Try a regular web page.'); }
}

async function preview() {
  const current = ++revision;
  $('save').disabled = true;
  $('message').textContent = 'Reading…';
  $('preview').textContent = '';
  $('picture').hidden = true;
  const kind = $('kind').value;
  $('images').hidden = kind !== 'image';
  try {
    const image = page.images[$('images').selectedIndex];
    const result = kind === 'page' ? await run(readPage) : kind === 'image' ? await run(readImage, [image.index, image.src]) : page;
    if (current !== revision) return;
    if (!result) throw new Error('Bring the whole image into view and try again.');
    if (result.url !== page.url) throw new Error('The page changed. Try again.');
    if (kind === 'image') {
      const data = result.data || await visibleCrop(tab, result);
      if (current !== revision) return;
      if (!data.startsWith('data:image/png;base64,') || data.length > 11_184_834) throw new Error('Try a smaller picture.');
      $('picture').src = data;
      $('picture').hidden = false;
      $('preview').textContent = result.data ? '' : 'Only the part of the screen shown here will be saved.';
      content = { image: data.split(',')[1] };
    } else {
      const text = kind === 'page' ? result.text : result.selection;
      if (!text) throw new Error('No readable text. Select a passage instead.');
      if (text.length > 500000) throw new Error('This is too long. Select a shorter passage.');
      $('preview').textContent = text.length > 240 ? text.slice(0, 240) + '…' : text;
      content = { text };
    }
    $('title').value = (result.title || page.title || new URL(page.url).hostname).slice(0, 300);
    $('message').textContent = '';
    $('save').disabled = false;
  } catch (err) {
    if (current === revision) $('message').textContent = err.message;
  }
}

async function start() {
  $('retry').hidden = true;
  $('message').textContent = '';
  const status = await request('status');
  if (!status) return;
  if (!status.story) throw new Error('Open a story in ChadGPT first.');
  story = status.story;
  $('destination').textContent = `${status.name} › Research`;
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!/^https?:\/\//.test(tab?.url)) throw new Error('Open a web page to save a clip.');
  page = await run(inspectPage);
  const { pending } = await chrome.storage.session.get('pending');
  await chrome.storage.session.remove('pending');
  const menu = pending?.tab === tab.id && pending.url === page.url && Date.now() - pending.at < 60000 ? pending : null;
  if (menu?.selection && !page.selection) page.selection = menu.selection;
  if (menu?.kind === 'image' && !page.images.some(img => img.src === menu.src)) {
    throw new Error('Can’t see that image. Open it in a new tab and try again.');
  }
  $('kind').options[0].disabled = !page.selection;
  $('kind').options[2].disabled = !page.images.length;
  $('images').replaceChildren(...page.images.map((img, i) => new Option(img.label, i)));
  $('images').selectedIndex = Math.max(0, page.images.findIndex(img => img.src === menu?.src));
  $('kind').value = menu?.kind || (page.selection ? 'selection' : 'page');
  $('clip').hidden = false;
  await preview();
}

$('pair').onsubmit = async event => {
  event.preventDefault();
  try {
    const { token } = await request('pair', { code: $('code').value });
    await chrome.storage.local.set({ token });
    $('pair').hidden = true;
    await start();
  } catch (err) { failed(err); }
};
$('clip').onsubmit = async event => {
  event.preventDefault();
  if ($('save').disabled) return;
  $('kind').disabled = $('images').disabled = $('save').disabled = true;
  $('message').textContent = 'Saving…';
  try {
    const result = await request('clip', { story, url: page.url, title: $('title').value, note: $('note').value, ...content });
    if (!result) return;
    $('clip').hidden = true;
    $('message').textContent = 'Saved to Research.';
  } catch (err) { failed(err); }
  finally { $('kind').disabled = $('images').disabled = false; }
};
$('images').onchange = $('kind').onchange = preview;
$('retry').onclick = () => start().catch(failed);
start().catch(failed);
