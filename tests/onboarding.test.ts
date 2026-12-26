// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_PREFS, type BrainId, type ChadEvent } from '../core/contract';
import { Onboarding } from '../src/onboarding/Onboarding';

let root: Root;
let host: HTMLDivElement;
let event: (value: ChadEvent) => void;
const done = vi.fn();
const invoke = vi.fn<(name: string, ...args: unknown[]) => Promise<unknown>>();
const ready = (id: BrainId) => ({ id, signedIn: true, installed: true });

function render() {
  root = createRoot(host);
  return act(async () => root.render(createElement(Onboarding, { onDone: done })));
}

async function restart() {
  await act(async () => root.unmount());
  await render();
}

function button(label: string) {
  const match = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.startsWith(label));
  if (!match) throw new Error(`Couldn’t find ${label}: ${host.textContent}`);
  return match;
}

async function click(label: string) {
  await act(async () => button(label).click());
}

beforeEach(async () => {
  localStorage.clear();
  done.mockClear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', async () => new Response('missing art', { status: 404 }));
  Object.defineProperty(window, 'gitscribe', { configurable: true, value: {
    invoke, onChadEvent: (listener: typeof event) => { event = listener; return () => {}; },
  } });
  invoke.mockReset().mockImplementation(async (name, id) => {
    switch (name) {
      case 'installBrain': return { id, signedIn: false, installed: true };
      case 'brainStatus': return [ready('claude'), ready('chatgpt')];
      case 'signInBrain': return ready(id as BrainId);
      case 'getPrefs': return DEFAULT_PREFS;
      case 'setPrefs': return { ...DEFAULT_PREFS, ...id as object };
      case 'githubStatus': return { configured: true, signedIn: false };
      case 'startGitHubSignIn': return { userCode: 'ABCD-1234' };
      case 'finishGitHubSignIn': return { configured: true, signedIn: true, login: 'writer' };
      case 'falStatus': return { connected: false };
      case 'connectFal': return { connected: true };
      case 'listVoices': return [{ id: 'bray', name: 'Bray', builtIn: true }, { id: 'river', name: 'River', builtIn: true }];
      case 'createStory': return { root: '/books/Fog' };
      case 'createStoryRepo': return { url: 'https://github.com/writer/Fog.git' };
      case 'openProject': return { root: '/books/Fog', remote: 'https://github.com/writer/Fog.git' };
      case 'sync': return { ok: false };
      default: throw new Error(`Unexpected request: ${name}`);
    }
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  await render();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete window.gitscribe;
  vi.unstubAllGlobals();
});

it('works without art, requires a working brain, retries setup and lets every optional step pass', async () => {
  expect(host.textContent).toContain('Look at me.');
  await click('Choose a brain');
  expect(host.textContent).not.toContain('Skip');
  invoke.mockRejectedValueOnce(new Error('Download interrupted.'));
  await click('Use ChatGPT');
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Download interrupted.');
  await restart();
  const install = Promise.withResolvers<unknown>();
  invoke.mockReturnValueOnce(install.promise);
  await click('Continue with ChatGPT');
  await act(async () => event({ type: 'install', target: 'chatgpt', progress: 0.25, label: 'Downloading' }));
  expect(host.querySelector('progress')?.value).toBe(.25);
  await act(async () => install.resolve({ id: 'chatgpt', installed: true, signedIn: false }));
  expect(invoke).toHaveBeenCalledWith('signInBrain', 'chatgpt');
  await click('Skip backup');
  await click('Skip fal');
  await click('Continue to story');
  await click('Skip for now');
  expect(done).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledWith('setPrefs', { onboarded: true });
  expect(invoke).not.toHaveBeenCalledWith('createStory', expect.anything());
});

it('resumes after setup, saves voice selection and retries only the failed first upload', async () => {
  await click('Choose a brain');
  await click('Use Claude');
  expect(invoke).toHaveBeenCalledWith('setPrefs', expect.objectContaining({ brain: 'claude' }));
  await click('Get GitHub code');
  expect(host.textContent).toContain('ABCD-1234');
  expect(localStorage.getItem('chadgpt.setup')).not.toContain('ABCD-1234');
  await click('Open GitHub');
  await click('Use private backup');
  await restart();
  await click('Connect fal');
  await click('Choose a voice');
  await click('Pick or add a voice');
  const picker = host.querySelector('select')!;
  await act(async () => {
    picker.value = 'river';
    picker.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(invoke).toHaveBeenCalledWith('setPrefs', { voice: 'river' });
  await click('Use selected voice');
  const title = host.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(title, 'Fog');
    title.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await restart();
  await click('Create and back up');
  expect(host.querySelector('[role=alert]')?.textContent).toContain('safe on this computer');
  expect(done).not.toHaveBeenCalled();
  await restart();
  invoke.mockResolvedValueOnce({ root: '/books/Fog', remote: 'https://github.com/writer/Fog.git' }).mockResolvedValueOnce({ ok: true });
  await click('Retry backup');
  expect(invoke.mock.calls.filter(([method]) => method === 'createStory')).toEqual([['createStory', 'Fog', false]]);
  expect(invoke.mock.calls.filter(([method]) => method === 'createStoryRepo')).toEqual([['createStoryRepo', 'Fog']]);
  expect(done).toHaveBeenCalledOnce();
});
